'use strict'
/**
 * Extension-host test: runs inside a real VS Code window against a real Rex server.
 * VS Code loads this file through --extensionTestsPath and calls run(). See launch.js.
 *
 * Phase 1: a fresh workspace with autoLink on gets its own session and a terminal; typing reaches
 *          Rex and output comes back; a new tab opens; a tab closed in Rex closes here. Then: a
 *          program that exits, a split tab, the extension switched off and on again, a dropped
 *          connection, and unlinking and linking again by ID.
 * Phase 2: the same workspace opened again is linked to its session again and gets a terminal back
 *          by itself; when the session is destroyed in Rex, the terminals close and the link is
 *          forgotten.
 * Phase 3: another workspace, whose folder is named like a session that has no terminal in that
 *          folder: autoLink must leave the session alone and create nothing.
 *
 * A phase is a list of scenarios. One that fails is reported and the next still runs, from a known
 * state (see baseline); the phase fails at the end if any scenario did.
 *
 * What phase 2 cannot test: VS Code keeps the storage of a window started with --extensionTestsPath
 * in memory, so the link by ID and the list of open terminals that phase 1 saved in workspaceState
 * are gone when the window opens again. Phase 2 gets back in through autoLink (the session has a
 * terminal in this folder), not through the saved link. Reopening terminals from the saved list is
 * tested inside one window instead, by switching the extension off and on again in phase 1.
 */
const vscode = require('vscode')
const fs = require('fs')
const os = require('os')
const path = require('path')
const assert = require('assert')
const rexlink = require(path.join(__dirname, '..', '..', 'rexlink.js'))
const core = require(path.join(__dirname, '..', '..', 'core.js'))

const DIR = process.env.REX_TABS_TEST_DIR
const PHASE = process.env.REX_TABS_TEST_PHASE || '1'
const OUT = path.join(DIR, `phase${PHASE}.log`)
const EXT_LOG = path.join(DIR, `phase${PHASE}.ext.log`) // what the extension wrote to its output channel
const HANDOFF = path.join(DIR, 'handoff.json') // phase 1 -> phase 2
const SAMENAME = path.join(DIR, 'samename.json') // launch.js -> phase 3: the session it made
const PRESET = { columns: 97, rows: 31 } // a terminal size no VS Code tab has by chance
const SHELL = '(zsh|bash|fish|sh)' // the programs a new terminal is expected to run ("shell" is the extension's name for a terminal whose program it does not know yet)

const failed = []

function say(line) {
  fs.appendFileSync(OUT, line + '\n')
  console.log(line)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(what, ms, cond) {
  const until = Date.now() + ms
  for (;;) {
    let value
    try {
      value = await cond()
    } catch (_) {
      value = false
    }
    if (value) return value
    if (Date.now() > until) throw new Error(`timed out after ${ms} ms waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

async function outsider() {
  const socket = core.resolveSocket({ setting: '', platform: process.platform, env: process.env, home: os.homedir(), uid: process.getuid && process.getuid(), exists: (p) => fs.existsSync(p) })
  return rexlink.connect({ socketPath: socket.path, clientName: 'rex-tabs-host-test' })
}

// --- small helpers -----------------------------------------------------------

const short = (id) => String(id).replace(/^(\w+):.*(.{6})$/, '$1:…$2')
const dims = (d) => (d ? `${d.columns}x${d.rows}` : 'none')
const ptyList = (c) => Array.from(c.ptys.values())
const saved = (c) => c.context.workspaceState.get('openTerminals') || []
const savedIds = (c) => saved(c).map((i) => i.blockId)
const bar = (c) => c.specs().map((s) => s.text).join(' | ')
/** The status bar entry of one terminal: its command carries the block ID. */
const barEntry = (c, blockId) => c.specs().find((s) => s.command && s.command.arguments && s.command.arguments[0] === blockId)
/** Is this VS Code terminal one of the extension's (it carries a pty), and not a plain shell VS Code started? */
const isRexTerminal = (t) => !!(t.creationOptions && t.creationOptions.pty)
/** A terminal that is open in VS Code and attached to its Rex terminal. */
const attachedPty = (c, blockId) => {
  const p = c.ptys.get(blockId)
  return p && p.terminal && p.term && !p.closed ? p : null
}

/** Everything about the window's state that explains a failure, in one line. */
function state(c) {
  const pty = (p) => `${short(p.blockId)}{tab:${!!p.terminal},stream:${p.term ? (p.term.own ? 'owner' : 'viewer') : 'none'},opened:${p.opened},closed:${p.closed},dims:${dims(p.dims)}}`
  return [
    `status=${c.status}${c.problem ? ` (${c.problem})` : ''}`,
    `session=${c.sessionId ? short(c.sessionId) : 'null'}`,
    `saved link=${c.linkedId() ? short(c.linkedId()) : 'none'}`,
    `declined=${c.declined}`,
    `connection=${c.link ? (c.link.closed ? 'closed' : 'open') : 'none'}`,
    `enabled=${c.enabled()}`,
    `status bar=[${bar(c)}] (${c.items.length} items)`,
    `terminals=[${ptyList(c).map(pty).join(', ')}]`,
    `VS Code terminals=[${vscode.window.terminals.map((t) => `"${t.name}"${isRexTerminal(t) ? '' : ' (not a Rex terminal)'}`).join(', ')}]`,
    `restore list=${JSON.stringify(savedIds(c).map(short))}`,
  ].join('; ')
}

/** Run one scenario. A failure is recorded and reported with the window's state; the caller goes on. */
async function scenario(S, name, work) {
  say(`--- ${name}`)
  const t0 = Date.now()
  try {
    await work()
    say(`ok (${((Date.now() - t0) / 1000).toFixed(1)} s): ${name}`)
    return true
  } catch (err) {
    failed.push(name)
    say(`FAILED: ${name}: ${err && err.stack ? err.stack : err}`)
    try {
      say(`  state: ${state(S.c)}`)
    } catch (_) {
      // the state line is a convenience
    }
    return false
  }
}

/**
 * Note what VS Code tells each terminal about its size, and how the terminal then attaches, without
 * changing what the extension does with it. The "viewer sizing" scenarios report these notes.
 */
function watchPtys(c) {
  const fmt = (d) => (d ? `${d.columns}x${d.rows}` : 'no size')
  const watch = (p) => {
    if (p.__calls) return p
    p.__calls = p.opened ? ['(open() came before the test was watching)'] : []
    const at = () => `+${Date.now() - p.createdAt}ms`
    for (const name of ['open', 'setDimensions']) {
      const original = p[name]
      p[name] = function (d) {
        p.__calls.push(`${at()} ${name}(${fmt(d)})`)
        return original.call(this, d)
      }
    }
    const attach = p.attach
    p.attach = function () {
      const link = this.controller.link
      if (!this.term && !this.opening && !this.closed && this.opened && link && !link.closed && this.controller.sessionId) {
        p.__calls.push(`${at()} attach as ${this.dims ? `owner at ${fmt(this.dims)}` : 'viewer'}`)
      }
      return attach.call(this)
    }
    return p
  }
  const make = c.makePty
  c.makePty = function (blockId) {
    return watch(make.call(this, blockId))
  }
  for (const p of c.ptys.values()) watch(p)
}

/** Note each time VS Code asks the extension for its terminal profile, and how that ends. */
function watchProfile(S) {
  const c = S.c
  S.profileCalls = []
  const original = c.provideProfile
  c.provideProfile = function () {
    const call = { result: 'no answer yet' }
    S.profileCalls.push(call)
    const answer = original.call(this)
    Promise.resolve(answer).then(
      () => (call.result = 'gave a terminal'),
      (err) => (call.result = `failed: ${err && err.message}`),
    )
    return answer
  }
}

/** Copy what the extension logs to a file, so a failed phase can show it. */
function tapLog(c) {
  for (const level of ['info', 'warn', 'error']) {
    const original = c.log[level]
    c.log[level] = (message) => {
      try {
        fs.appendFileSync(EXT_LOG, `${new Date().toISOString().slice(11, 23)} ${level} ${message}\n`)
      } catch (_) {
        // never let the copy break the extension
      }
      return original(message)
    }
  }
}

/**
 * Does VS Code keep this window's workspaceState on disk? Not in a test window (see the top of this
 * file). A state.vscdb in the workspace's storage folder is the sign that it does.
 */
function stateIsOnDisk(c) {
  try {
    return fs.existsSync(path.join(path.dirname(c.context.storageUri.fsPath), 'state.vscdb'))
  } catch (_) {
    return false
  }
}

/** Type a command and wait for what only the shell can print: the typed text has $((a*b)), the output the product. */
/**
 * The size VS Code's own emulator has for a terminal, asked of the emulator itself: move the cursor
 * as far down and right as it goes and have it report where that is. The reply comes back through
 * handleInput like typing would; rexlink does not pass such replies on to the program.
 */
function emulatorSize(pty) {
  return new Promise((resolve) => {
    const forward = pty.handleInput
    const done = (value) => {
      clearTimeout(timer)
      delete pty.handleInput
      resolve(value)
    }
    const timer = setTimeout(() => done(null), 3000)
    pty.handleInput = (data) => {
      const m = /\x1b\[(\d+);(\d+)R/.exec(data)
      if (m) done({ columns: Number(m[2]), rows: Number(m[1]) })
      else forward.call(pty, data)
    }
    pty._write.fire('\x1b7\x1b[999;999H\x1b[6n\x1b8')
  })
}

async function roundTrip(pty, tag, a, b) {
  const want = `${tag}-${a * b}`
  pty.terminal.sendText(`echo ${tag}-$((${a}*${b}))`)
  await waitFor(`"${want}" to come back after typing into ${short(pty.blockId)}`, 15000, () => pty.recent.includes(want))
  return want
}

function setEnabled(S, value) {
  return vscode.workspace.getConfiguration().update(`${S.NS}.enabled`, value, vscode.ConfigurationTarget.Global)
}

/** Run "New Tab" and wait for the terminal it opens. */
async function newTab(S) {
  const c = S.c
  const had = new Set(c.ptys.keys())
  await vscode.commands.executeCommand(`${S.NS}.newTab`)
  return waitFor('a new terminal after New Tab', 15000, () => {
    const p = ptyList(c).find((x) => !had.has(x.blockId))
    return p && p.terminal && p.term && c.pane(p.blockId) ? p : null
  })
}

/**
 * Bring the window back to where every scenario starts, whatever the one before left behind:
 * switched on, linked to the test session, connected, with the first terminal open and attached.
 */
async function baseline(S) {
  const c = S.c
  if (!c.enabled()) await setEnabled(S, undefined)
  if (!c.linkedId()) await c.linkTo({ id: S.sessionId })
  await waitFor('baseline: linked and connected', 30000, () => c.status === 'ready' && c.sessionId === S.sessionId && c.link && !c.link.closed && c.view)
  // A terminal the extension does not track, left behind by a scenario that failed, would be counted by the next one.
  const tracked = new Set(ptyList(c).map((p) => p.terminal))
  const strays = vscode.window.terminals.filter((t) => !tracked.has(t))
  for (const t of strays) {
    say(`  (closing "${t.name}", ${isRexTerminal(t) ? 'a Rex terminal the extension no longer tracks' : 'which is not a Rex terminal'}, left by an earlier scenario)`)
    t.dispose()
  }
  if (strays.length) await waitFor('baseline: the stray terminals to close', 5000, () => !vscode.window.terminals.some((t) => strays.includes(t)))
  if (!attachedPty(c, S.firstBlock)) await vscode.commands.executeCommand(`${S.NS}.openPane`, S.firstBlock)
  S.first = await waitFor('baseline: the first terminal open and attached', 15000, () => attachedPty(c, S.firstBlock))
}

/** A second tab, open here beside the first. Made once; later scenarios use it again. */
async function ensureSecond(S) {
  const c = S.c
  if (S.secondBlock && c.pane(S.secondBlock)) {
    if (!attachedPty(c, S.secondBlock)) await vscode.commands.executeCommand(`${S.NS}.openPane`, S.secondBlock)
    return waitFor('the second terminal open and attached', 15000, () => attachedPty(c, S.secondBlock))
  }
  const p = await newTab(S)
  S.secondBlock = p.blockId
  return p
}

/**
 * Viewer sizing, observed and not asserted. `ids` are terminals that were just restored into the
 * same place (one editor group, or the panel), so all but one are behind another. For each: what
 * VS Code told it about its size, whether it attached as owner or viewer, and what size and owner
 * Rex reports. Then the ones behind are shown, and looked at again. `behind` says in words where
 * they were; `noneInFront` that not even one of them was visible.
 */
async function observeViewerSizing(S, when, ids, preset, { behind, noneInFront }) {
  const { c, other } = S
  const me = () => (c.link ? c.link.clientId : null)
  const who = (owner) => (owner == null ? 'nobody' : owner === me() ? 'this window' : `another client (${short(owner)})`)
  const look = async (id) => {
    const p = c.ptys.get(id)
    const size = await other.blockCall(S.sessionId, id, 'size')
    const asked = (size.desired || []).find((d) => d.client_id === me())
    const text = `pty.dims=${dims(p && p.dims)}, term.own=${p && p.term ? p.term.own : 'not attached'}, Rex size ${size.columns}x${size.rows} owned by ${who(size.owner)}, this window asked Rex for ${asked ? `${asked.columns}x${asked.rows}` : 'no size'}`
    return { id, size, text, calls: p && p.__calls ? p.__calls.slice(0, 8).join(', ') : '(not watched)' }
  }
  await sleep(2500) // past the 1.5 s a terminal waits for a size, and the attach that follows
  const tabs = []
  for (const g of vscode.window.tabGroups.all) for (const t of g.tabs) if (t.input instanceof vscode.TabInputTerminal) tabs.push({ label: t.label, shown: t.isActive, column: g.viewColumn })
  const active = c.activeBlock()
  say(`viewer sizing (${when}): preset from outside to ${preset ? dims(preset) : '(nothing)'} with no owner; terminal tabs in order: ${tabs.map((t) => `"${t.label}" ${t.shown ? 'shown' : 'background'} in column ${t.column}`).join(', ') || 'none'}; active terminal: ${active ? short(active) : 'none'}`)
  // Editor tabs are in the order the terminals were restored. Without them (the panel), the active terminal is the one shown.
  const isShown = (id, i) => !noneInFront && (tabs.length === ids.length ? tabs[i].shown : id === active)
  const background = []
  for (const [i, id] of ids.entries()) {
    const r = await look(id)
    const shown = isShown(id, i)
    say(`  ${shown ? 'in front' : 'behind  '} ${short(id)}: ${r.text}; VS Code and the terminal: ${r.calls || 'nothing yet'}`)
    if (!shown) background.push(r)
  }
  if (!background.length) say('  no terminal is behind another, so there is nothing to compare')
  for (const r of background) {
    const took = r.size.owner != null && r.size.owner === me()
    const resized = !!preset && (r.size.columns !== preset.columns || r.size.rows !== preset.rows)
    say(`  => ${short(r.id)}, ${behind}: ${took ? 'TOOK ownership of its Rex terminal' : 'did not take ownership'}; the Rex terminal ${resized ? `WAS RESIZED to ${r.size.columns}x${r.size.rows}` : 'kept its size'}`)
    await vscode.commands.executeCommand(`${S.NS}.openPane`, r.id)
    await sleep(2000)
    const after = await look(r.id)
    say(`     after showing it: ${after.text}; VS Code and the terminal: ${after.calls}`)
  }
}

// --- phase 1 -----------------------------------------------------------------

async function phase1(S) {
  const c = S.c
  const linked = await scenario(S, 'a fresh workspace gets its own session and a terminal', async () => {
    await waitFor('the workspace to be linked to a new session', 20000, () => c.status === 'ready' && c.sessionId && c.view)
    assert.strictEqual(c.view.label, 'rexlink-test-host', 'session is named after the folder')
    say(`linked: ${c.sessionId} label=${c.view.label}`)
    S.sessionId = c.sessionId

    const first = await waitFor('the first terminal to attach', 15000, () => {
      const p = Array.from(c.ptys.values())[0]
      return p && p.terminal && p.term && p.dims ? p : null
    })
    assert.strictEqual(vscode.window.terminals.length, 1, 'one VS Code terminal')
    say(`terminal open: ${first.blockId} at ${first.dims.columns}x${first.dims.rows}, name "${first.terminal.name}"`)
    S.first = first
    S.firstBlock = first.blockId

    first.terminal.sendText('echo host-$((6*7))')
    await waitFor('typed input to run in Rex and its output to come back', 15000, () => first.recent.includes('host-42'))
    say('round trip: typed "echo host-$((6*7))", saw host-42 in the terminal output')
  })
  if (!linked) return // without a session and a terminal there is nothing else to test

  const other = (S.other = await outsider())
  try {
    await other.watchSession(S.sessionId)

    await scenario(S, 'size, working directory and names', async () => {
      const first = S.first
      const size = await waitFor('Rex to size the terminal to the VS Code tab', 8000, async () => {
        const s = await other.blockCall(c.sessionId, first.blockId, 'size')
        return s.columns === first.dims.columns && s.rows === first.dims.rows && s.owner === c.link.clientId ? s : null
      })
      say(`size in Rex: ${size.columns}x${size.rows}, owned by this window`)
      const text = (await other.blockCall(c.sessionId, first.blockId, 'format', { format: 'text', trim: true })).content || ''
      assert.ok(text.includes('host-42'), 'Rex itself shows the output')
      const proc = await other.blockCall(c.sessionId, first.blockId, 'process')
      const here = fs.realpathSync(vscode.workspace.workspaceFolders[0].uri.fsPath)
      assert.strictEqual(fs.realpathSync(proc.foreground.cwd), here, 'the session starts in the workspace folder')
      say(`cwd in Rex: ${proc.foreground.cwd}`)

      await waitFor('the status bar to name the tab after its program', 8000, () => /^1:(zsh|bash|fish|sh)\*?$/.test((c.specs()[1] || {}).text || ''))
      say(`status bar: ${bar(c)}`)
      await waitFor(`the terminal tab to be named after the program (it is "${first.terminal.name}")`, 8000, () => new RegExp(`^${SHELL}$`).test(first.terminal.name))
      say(`terminal tab: "${first.terminal.name}"`)
    })

    await scenario(S, 'new tab, terminal profile, focusing an open terminal, tab closed in Rex', async () => {
      await baseline(S)
      const first = S.first
      await vscode.commands.executeCommand('rexTabs.newTab')
      const second = await waitFor('a second terminal after New Tab', 15000, () => {
        const ps = Array.from(c.ptys.values())
        return ps.length === 2 && ps[1].term && core.panes(c.view).length === 2 ? ps[1] : null
      })
      assert.strictEqual(vscode.window.terminals.length, 2)
      const viewAfter = await other.call('session.view', { session_id: c.sessionId })
      assert.strictEqual(viewAfter.active_window_id, c.view.windows[0].window_id, 'a new tab does not switch the active tab for other Rex clients')
      say(`new tab: ${second.blockId}; status bar: ${bar(c)}`)

      // "New Terminal" with the Rex profile as the default profile makes a new Rex tab too.
      // In its first moments a window may not know the contributed profile yet: VS Code then starts the
      // system's shell without asking the extension. Such a terminal is closed and the command run again.
      let third = null
      for (let attempt = 1; !third && attempt <= 5; attempt++) {
        const had = new Set(vscode.window.terminals)
        const asked = S.profileCalls.length
        const age = Date.now() - S.startedAt
        await vscode.commands.executeCommand('workbench.action.terminal.new')
        const made = await waitFor('"New Terminal" to make a terminal', 15000, () => {
          const ps = Array.from(c.ptys.values())
          if (ps.length === 3 && ps[2].terminal && ps[2].term && core.panes(c.view).length === 3) return { rex: ps[2] }
          const plain = vscode.window.terminals.find((t) => !had.has(t) && !isRexTerminal(t))
          return plain ? { plain } : null
        }).catch((err) => {
          throw new Error(`${err.message}; VS Code asked for the Rex profile ${S.profileCalls.length - asked} time(s): ${S.profileCalls.slice(asked).map((p) => p.result).join(', ') || '-'}`)
        })
        if (made.rex) {
          third = made.rex
          break
        }
        say(`note: "New Terminal" ${age} ms into the test made a plain terminal "${made.plain.name}", not a Rex tab; VS Code asked the extension for its profile ${S.profileCalls.length - asked} time(s). Closed it; trying again (attempt ${attempt} of 5)`)
        made.plain.dispose()
        await waitFor('the plain terminal to close', 5000, () => !vscode.window.terminals.includes(made.plain))
        await sleep(1000)
      }
      assert.ok(third, 'a terminal made through the Rex terminal profile')
      assert.strictEqual(vscode.window.terminals.length, 3)
      say(`terminal profile: "New Terminal" opened ${third.blockId} as a third Rex tab; VS Code and the terminal: ${third.__calls.slice(0, 4).join(', ')}`)
      await other.call('block.close', { session_id: c.sessionId, block_id: third.blockId })
      await waitFor('that tab to close again', 10000, () => c.ptys.size === 2 && vscode.window.terminals.length === 2)

      // Clicking a tab that is already open focuses it instead of opening another.
      await vscode.commands.executeCommand('rexTabs.openPane', first.blockId)
      await sleep(500)
      assert.strictEqual(vscode.window.terminals.length, 2, 'opening an open terminal makes no new one')
      assert.strictEqual(vscode.window.activeTerminal, first.terminal, 'and focuses the existing one')

      await other.call('block.close', { session_id: c.sessionId, block_id: second.blockId })
      await waitFor('the tab closed in Rex to close here', 10000, () => c.ptys.size === 1 && vscode.window.terminals.length === 1 && core.panes(c.view).length === 1)
      await waitFor('the saved terminal list to drop it', 5000, () => saved(c).length === 1)
      say('closed in Rex: the VS Code tab went away and is no longer in the restore list')
    })

    await scenario(S, 'program exit: "exit" typed in a terminal closes its tab and drops it from the restore list', async () => {
      await baseline(S)
      const tab = await newTab(S) // not the session's last tab, so the session outlives it
      const id = tab.blockId
      await waitFor('the new tab to be in the restore list', 5000, () => savedIds(c).includes(id))
      await roundTrip(tab, 'before-exit', 3, 5) // its shell is up and reads what is typed
      const count = vscode.window.terminals.length
      tab.terminal.sendText('exit')
      await waitFor('the VS Code tab to close once the shell has exited', 15000, () => !c.ptys.has(id) && !vscode.window.terminals.includes(tab.terminal) && vscode.window.terminals.length === count - 1)
      await waitFor('the restore list to drop it', 5000, () => !savedIds(c).includes(id))
      await waitFor('the status bar to drop it', 5000, () => !c.pane(id) && !barEntry(c, id))
      const view = await other.call('session.view', { session_id: S.sessionId })
      assert.ok(!core.panes(view).some((p) => p.blockId === id), 'the terminal is gone in Rex')
      assert.ok(S.first.term && !S.first.closed, 'the other terminal stays attached')
      const exit = tab.terminal.exitStatus
      say(`program exit: ${short(id)} closed here (exit status ${exit ? `code=${exit.code} reason=${exit.reason}` : 'not set'}); restore list ${JSON.stringify(savedIds(c).map(short))}; status bar: ${bar(c)}`)
    })

    await scenario(S, 'another client owns a terminal at a smaller size: the tab takes that shape, and typing takes it back', async () => {
      await baseline(S)
      const first = S.first
      const id = first.blockId
      await waitFor('the first terminal to be owned by this window at its own size', 8000, async () => {
        const s = await other.blockCall(S.sessionId, id, 'size')
        return first.laidOut && s.owner === c.link.clientId && s.columns === first.dims.columns && s.rows === first.dims.rows
      })
      const own = { columns: first.dims.columns, rows: first.dims.rows }
      assert.ok(own.columns > 60 && own.rows > 20, `the tab (${dims(own)}) is larger than the 60x20 used here`)
      assert.deepStrictEqual(await emulatorSize(first), own, 'the emulator starts at the tab\'s own size')
      // as a phone would: take the terminal and make it small
      await other.call('session.own_block', { session_id: S.sessionId, block_ids: [id], mode: 'take' })
      await other.blockCall(S.sessionId, id, 'resize', { columns: 60, rows: 20 })
      await waitFor('the tab to be drawn at the other client\'s size', 5000, () => first.override && first.override.columns === 60 && first.override.rows === 20)
      await sleep(2000) // long enough for VS Code to report the new shape back, which must not be taken for the tab's own size
      let size = await other.blockCall(S.sessionId, id, 'size')
      assert.strictEqual(size.owner, other.clientId, 'the other client still owns the terminal')
      assert.strictEqual(`${size.columns}x${size.rows}`, '60x20', 'the terminal keeps the other client\'s size')
      assert.deepStrictEqual({ columns: first.dims.columns, rows: first.dims.rows }, own, 'the tab still knows its own size')
      assert.deepStrictEqual(first.override, { columns: 60, rows: 20 }, 'and stays drawn at the other client\'s size')
      const drawn = await emulatorSize(first)
      say(`VS Code's emulator says it is ${dims(drawn)} (the tab's own size is ${dims(own)})`)
      assert.deepStrictEqual(drawn, { columns: 60, rows: 20 }, 'VS Code really draws the terminal at the other client\'s size')
      say(`other client took ${short(id)} at 60x20: tab drawn at ${dims(first.override)}, its own size ${dims(first.dims)} remembered; Rex ${size.columns}x${size.rows}`)
      // the other client lets go without changing the size, as a phone that leaves does: Rex announces the new
      // owner but sends nothing on the stream. The tab must notice, ask for its size, and be drawn normally again.
      await other.call('session.disown_block', { session_id: S.sessionId, block_ids: [id] })
      let free
      // Rex hands a terminal that is given up to the client that claimed it most recently before: this window, which had it until the other client took it.
      await waitFor('the tab to get its own size back once the other client has let go', 8000, async () => {
        size = await other.blockCall(S.sessionId, id, 'size')
        free = await emulatorSize(first)
        return size.owner !== other.clientId && size.columns === own.columns && size.rows === own.rows && first.override === undefined && !!free && free.columns === own.columns && free.rows === own.rows
      })
      assert.ok(size.owner == null || size.owner === c.link.clientId, 'the terminal is this window\'s again, or nobody\'s')
      say(`other client let go: ${short(id)} is ${size.owner == null ? 'nobody\'s' : 'this window\'s again'}, Rex ${size.columns}x${size.rows}, VS Code's emulator ${dims(free)}, without a key being pressed`)
      // taken again from outside, then typing here takes it back at the tab's own size
      await other.call('session.own_block', { session_id: S.sessionId, block_ids: [id], mode: 'take' })
      await other.blockCall(S.sessionId, id, 'resize', { columns: 60, rows: 20 })
      await waitFor('the tab to be drawn at the other client\'s size again', 5000, () => first.override && first.override.columns === 60 && first.override.rows === 20)
      await roundTrip(first, 'take-back', 6, 7)
      await waitFor('this window to own the terminal again, at the tab\'s own size, drawn normally', 8000, async () => {
        size = await other.blockCall(S.sessionId, id, 'size')
        return size.owner === c.link.clientId && size.columns === own.columns && size.rows === own.rows && first.override === undefined
      })
      let back
      await waitFor('VS Code to draw the terminal at the tab\'s own size again', 6000, async () => {
        back = await emulatorSize(first)
        return !!back && back.columns === own.columns && back.rows === own.rows
      })
      assert.deepStrictEqual({ columns: first.dims.columns, rows: first.dims.rows }, own, 'the tab\'s own size is unchanged')
      say(`typed in the tab: this window owns ${short(id)} again at ${size.columns}x${size.rows}; VS Code's emulator is ${dims(back)}`)
    })

    await scenario(S, 'a request from another client to perform an action is answered at once, and declined', async () => {
      await baseline(S)
      const started = Date.now()
      let failure
      try {
        await other.call('client.perform', { client_id: c.link.clientId, action: 'client.url.open', args: { url: 'https://example.invalid/' } }, { timeoutMs: 8000 })
      } catch (err) {
        failure = err
      }
      const took = Date.now() - started
      assert.ok(failure, 'the action is not performed')
      assert.strictEqual(failure.code, 'not_supported', `declined with a clear code (got ${failure.code}: ${failure.message})`)
      assert.ok(took < 3000, `answered at once (${took} ms), not left to time out`)
      say(`client.perform sent to this window: declined as ${failure.code} after ${took} ms`)
    })

    await scenario(S, 'split tab: panes are numbered N.1 and N.2 and each opens as its own terminal', async () => {
      await baseline(S)
      const first = S.first
      const tabNo = c.pane(first.blockId).tab
      const activeBefore = (await other.call('session.view', { session_id: S.sessionId })).active_window_id
      const block = { flavor: core.SHELL_FLAVOR, options: { cwd: vscode.workspace.workspaceFolders[0].uri.fsPath } }
      const res = await other.call('session.new_split', { session_id: S.sessionId, anchor_id: first.blockId, direction: 'horizontal', side: 'after', layout: { block } })
      const splitId = res.block_ids && res.block_ids[0]
      assert.ok(splitId, 'Rex made the split')
      const number = (id) => {
        const entry = barEntry(c, id)
        return entry ? entry.text.replace(/^\$\([^)]*\) /, '') : ''
      }
      await waitFor(`the status bar to number the panes ${tabNo}.1 and ${tabNo}.2`, 8000, () => number(first.blockId).startsWith(`${tabNo}.1:`) && number(splitId).startsWith(`${tabNo}.2:`))
      await waitFor('the new pane to be named after its program', 8000, () => new RegExp(`:${SHELL}\\*?$`).test(number(splitId)))
      say(`split from another client: status bar: ${bar(c)}; opened by itself here: ${c.ptys.has(splitId) ? 'yes' : 'no'}`)

      const count = vscode.window.terminals.length
      await vscode.commands.executeCommand(`${S.NS}.openPane`, splitId)
      const second = await waitFor('the new pane to open as a terminal of its own', 15000, () => attachedPty(c, splitId))
      assert.strictEqual(vscode.window.terminals.length, count + 1, 'one more VS Code terminal')
      assert.notStrictEqual(second.terminal, first.terminal, 'a terminal of its own')
      assert.ok(first.term && !first.closed, 'the first pane stays attached')
      // Each VS Code terminal carries its own pane.
      await roundTrip(second, 'right', 8, 8)
      await roundTrip(first, 'left', 5, 5)
      assert.ok(!first.recent.includes('right-64'), 'what is typed in the second pane does not show in the first')
      assert.ok(!second.recent.includes('left-25'), 'nor the other way round')
      const text = (await other.blockCall(S.sessionId, splitId, 'format', { format: 'text', trim: true })).content || ''
      assert.ok(text.includes('right-64'), 'Rex shows the output in the new pane')
      assert.strictEqual((await other.call('session.view', { session_id: S.sessionId })).active_window_id, activeBefore, 'the active tab is the same for other Rex clients')
      say(`split panes open: "${first.terminal.name}" (${number(first.blockId)}) and "${second.terminal.name}" (${number(splitId)}); status bar: ${bar(c)}`)

      await other.call('block.close', { session_id: S.sessionId, block_id: splitId })
      await waitFor('the pane closed in Rex to close here and the tab to be numbered plainly again', 10000, () => !c.ptys.has(splitId) && vscode.window.terminals.length === count && number(first.blockId).startsWith(`${tabNo}:`))
      say(`split closed in Rex: status bar: ${bar(c)}`)
    })

    await scenario(S, 'disable and re-enable: the terminals close, the link is kept, the same terminals come back', async () => {
      await baseline(S)
      await ensureSecond(S) // two terminals in one editor group: after the restore one is a background tab
      const doomed = (await newTab(S)).blockId // a third, closed in Rex while the extension is off: it must not come back
      const all = ptyList(c)
        .filter((p) => p.terminal && !p.closed)
        .map((p) => p.blockId)
      assert.ok(all.length >= 3 && all.includes(S.firstBlock) && all.includes(S.secondBlock) && all.includes(doomed), 'three terminals are open before switching off')
      const ids = all.filter((id) => id !== doomed)
      await waitFor('them to be attached and in the restore list', 10000, () => all.every((id) => attachedPty(c, id)) && all.every((id) => savedIds(c).includes(id)))
      const savedBefore = JSON.stringify(savedIds(c))
      const clientId = c.link.clientId

      await setEnabled(S, false)
      await waitFor('the terminals to close when the extension is switched off', 10000, () => c.ptys.size === 0 && vscode.window.terminals.length === 0)
      await waitFor('the window to go idle and drop its connection', 5000, () => c.status === 'idle' && !c.link && !c.sessionId)
      assert.strictEqual(c.context.workspaceState.get('sessionId'), S.sessionId, 'the link is kept')
      assert.strictEqual(JSON.stringify(savedIds(c)), savedBefore, 'and so is the list of terminals to reopen')
      assert.deepStrictEqual(c.specs(), [], 'nothing in the status bar while switched off')
      assert.strictEqual(c.items.length, 0, 'no status bar item is left')
      const live = core.panes(await other.call('session.view', { session_id: S.sessionId })).map((p) => p.blockId)
      assert.ok(all.every((id) => live.includes(id)), 'the Rex terminals keep running')
      await waitFor('this window to give the terminals back', 5000, async () => {
        for (const id of all) if ((await other.blockCall(S.sessionId, id, 'size')).owner === clientId) return false
        return true
      })
      say(`switched off: ${all.length} terminals closed here and still running in Rex, link and restore list kept, status bar empty, no connection held`)

      // Nobody owns the terminals now. Give them a size no VS Code tab has, so that what the restored terminals do to it shows.
      for (const id of ids) await other.blockCall(S.sessionId, id, 'resize', PRESET)
      for (const id of ids) {
        const s = await other.blockCall(S.sessionId, id, 'size')
        say(`  set from outside: ${short(id)} is ${s.columns}x${s.rows}, owned by ${s.owner == null ? 'nobody' : short(s.owner)}`)
      }
      // And one of the three ends in Rex while the extension is off.
      await other.call('block.close', { session_id: S.sessionId, block_id: doomed })
      await waitFor('it to be gone in Rex', 5000, async () => !core.panes(await other.call('session.view', { session_id: S.sessionId })).some((p) => p.blockId === doomed))

      await setEnabled(S, true)
      await waitFor('the terminals that still exist to come back', 20000, () => c.status === 'ready' && c.sessionId === S.sessionId && ids.every((id) => c.ptys.get(id) && c.ptys.get(id).terminal && !c.ptys.get(id).closed))
      await waitFor('them to attach', 10000, () => ids.every((id) => attachedPty(c, id)))
      if (c.creating) await c.creating // terminals are started one after another: nothing more is on its way
      assert.ok(!c.ptys.has(doomed), 'the terminal that was closed in Rex meanwhile is not reopened')
      assert.strictEqual(c.ptys.size, ids.length, 'exactly the terminals that still exist are back')
      await waitFor('VS Code to show exactly those', 5000, () => vscode.window.terminals.length === ids.length)
      await waitFor('the restore list to drop the one that is gone', 5000, () => JSON.stringify(savedIds(c)) === JSON.stringify(ids))
      S.first = c.ptys.get(S.firstBlock)
      S.restored = ids
      say(`switched on again: the ${ids.length} terminals that still exist are back and attached, the one closed in Rex meanwhile is not; restore list ${JSON.stringify(savedIds(c).map(short))}; status bar: ${bar(c)}`)
    })

    if (S.restored) {
      await scenario(S, 'viewer sizing of terminals restored into one editor group (observed, not asserted)', () =>
        observeViewerSizing(S, 'switched on again', S.restored, PRESET, { behind: 'in a background tab since the next terminal was restored over it' }),
      )
    }

    await scenario(S, 'viewer sizing of terminals restored into a closed panel (observed, not asserted)', async () => {
      await baseline(S)
      await ensureSecond(S)
      const ids = ptyList(c)
        .filter((p) => p.terminal && !p.closed)
        .map((p) => p.blockId)
      // After a restore the extension brings the terminal that was in front to the front again, which would open the
      // panel. So the one in front here is a third terminal that ends in Rex while the extension is off.
      const inFront = (await newTab(S)).blockId
      await waitFor('the new terminal to be the active one', 5000, () => c.activeBlock() === inFront)
      await sleep(300)
      const setLocation = (value) => vscode.workspace.getConfiguration().update(`${S.NS}.paneLocation`, value, vscode.ConfigurationTarget.Global)
      /** Switch the extension off, do `meanwhile`, switch it on again and wait for the terminals to be restored. */
      const offAndOn = async (meanwhile) => {
        await setEnabled(S, false)
        await waitFor('the terminals to close', 10000, () => c.ptys.size === 0 && vscode.window.terminals.length === 0)
        await waitFor('the window to go idle', 5000, () => c.status === 'idle' && !c.link)
        await meanwhile()
        await setEnabled(S, true)
        await waitFor('the terminals to be restored', 30000, () => c.status === 'ready' && ids.every((id) => attachedPty(c, id)))
        if (c.creating) await c.creating
      }
      try {
        await setLocation('panel')
        await offAndOn(async () => {
          await vscode.commands.executeCommand('workbench.action.closePanel')
          await other.call('block.close', { session_id: S.sessionId, block_id: inFront })
          await waitFor('the third terminal to be gone in Rex', 5000, async () => !core.panes(await other.call('session.view', { session_id: S.sessionId })).some((p) => p.blockId === inFront))
          for (const id of ids) await other.blockCall(S.sessionId, id, 'resize', PRESET)
        })
        await observeViewerSizing(S, 'restored into the panel, which was closed', ids, PRESET, { behind: 'in the panel, which was closed when it was restored and has not been opened since', noneInFront: true })
      } finally {
        // Back to terminals in the editor area, for the scenarios that follow.
        await setLocation(undefined)
        await offAndOn(() => vscode.commands.executeCommand('workbench.action.closePanel'))
        S.first = c.ptys.get(S.firstBlock)
      }
    })

    await scenario(S, 'connection drop: warning in the status bar, reconnects by itself, terminals reattach, none is duplicated', async () => {
      await baseline(S)
      await ensureSecond(S)
      const ids = ptyList(c)
        .filter((p) => p.terminal && !p.closed)
        .map((p) => p.blockId)
      await waitFor('every open terminal to be attached', 10000, () => ids.every((id) => attachedPty(c, id)))
      const drops = [
        ['closed with a close frame (1001)', (link) => link._ws.close(1001, 'host test')],
        ['socket cut without a close frame', (link) => link._ws._socket.destroy()],
      ]
      for (const [n, [how, drop]] of drops.entries()) {
        const old = c.link
        const streams = new Map(ids.map((id) => [id, c.ptys.get(id).term]))
        const ptys = new Map(ids.map((id) => [id, c.ptys.get(id)]))
        const count = vscode.window.terminals.length
        const t0 = Date.now()
        drop(old)
        await waitFor('the status bar to show the warning item', 3000, () => {
          const specs = c.specs()
          return specs.length === 1 && specs[0].text === '$(warning) Rex' && c.items.length === 1 && c.items[0].text === '$(warning) Rex'
        })
        const warned = Date.now() - t0
        assert.strictEqual(c.status, 'unreachable')
        const tooltip = c.specs()[0].tooltip
        await waitFor('the extension to reconnect by itself', 20000, () => c.status === 'ready' && c.link && c.link !== old && !c.link.closed && c.sessionId === S.sessionId)
        const reconnected = Date.now() - t0
        await waitFor('every terminal to reattach', 15000, () => ids.every((id) => attachedPty(c, id) && c.ptys.get(id).term !== streams.get(id)))
        await waitFor('the tabs to be back in the status bar', 5000, () => c.specs().length >= 3 && !!barEntry(c, S.firstBlock))
        assert.ok(ids.every((id) => c.ptys.get(id) === ptys.get(id)), 'the same VS Code terminals carry on')
        await roundTrip(S.first, `drop${n + 1}`, 7, 7 + n) // typing works again
        await sleep(1500) // a duplicate would have appeared by now
        assert.strictEqual(vscode.window.terminals.length, count, 'no second VS Code terminal appears')
        assert.strictEqual(c.ptys.size, ids.length, 'and the extension tracks no extra one')
        const size = await other.blockCall(S.sessionId, S.firstBlock, 'size')
        say(`connection ${how}: warning after ${warned} ms ("${tooltip}"), reconnected after ${reconnected} ms as a new client, ${ids.length} terminals reattached, typing works, still ${count} VS Code terminals; first terminal ${size.columns}x${size.rows} owned by ${size.owner === c.link.clientId ? 'this window' : size.owner == null ? 'nobody' : `another client (${short(size.owner)})`}`)
      }
    })

    await scenario(S, 'unlink: terminals close, status bar empties, the session keeps running; then link again by ID', async () => {
      await baseline(S)
      const sid = S.sessionId
      const clientId = c.link.clientId
      const panesBefore = core.panes(c.view).map((p) => p.blockId)
      const pidBefore = (await other.blockCall(sid, S.firstBlock, 'process')).foreground.pid
      assert.ok(vscode.window.terminals.length >= 1 && pidBefore, 'a terminal is open and its shell runs')

      await vscode.commands.executeCommand(`${S.NS}.unlink`)
      await waitFor('the VS Code terminals to close', 10000, () => vscode.window.terminals.length === 0 && c.ptys.size === 0)
      assert.deepStrictEqual(c.specs(), [], 'the status bar is empty')
      assert.strictEqual(c.items.length, 0, 'no status bar item is left')
      assert.strictEqual(c.context.workspaceState.get('sessionId'), undefined, 'workspaceState has no sessionId')
      assert.strictEqual(c.sessionId, null)
      assert.strictEqual(c.status, 'idle')
      say(`unlinked: terminals closed, status bar empty, no saved link; restore list now ${JSON.stringify(c.context.workspaceState.get('openTerminals'))}; connection ${c.link ? 'still held' : 'dropped'}`)

      // From the outside: the session and its terminals are still running.
      assert.ok(((await other.call('session.list')).sessions || []).some((s) => s.session_id === sid), 'the Rex session still exists')
      assert.deepStrictEqual(core.panes(await other.call('session.view', { session_id: sid })).map((p) => p.blockId), panesBefore, 'with the same terminals')
      assert.strictEqual((await other.blockCall(sid, S.firstBlock, 'process')).foreground.pid, pidBefore, 'and the same shell process in the first one')
      await other.blockCall(sid, S.firstBlock, 'write', { data: 'echo alive-$((4*4))\r' })
      await waitFor('the terminal to run a command typed from another client', 8000, async () => ((await other.blockCall(sid, S.firstBlock, 'format', { format: 'text', trim: true })).content || '').includes('alive-16'))
      await waitFor('this window to be gone from the server', 5000, async () => !((await other.call('client.list', {})).clients || []).some((cl) => cl.client_id === clientId))
      for (const id of panesBefore) assert.notStrictEqual((await other.blockCall(sid, id, 'size')).owner, clientId, 'no terminal is still owned by this window')
      // autoLink is on, but a workspace that was unlinked by hand must stay unlinked.
      await sleep(1500)
      assert.strictEqual(c.sessionId, null, 'stays unlinked')
      assert.strictEqual(c.linkedId(), null, 'stays unlinked')
      assert.strictEqual(((await other.call('session.list')).sessions || []).filter((s) => /^rexlink-test-host/.test(s.label)).length, 1, 'and no session was made in its place')
      say('from outside: session and terminals still running (same shell process, runs a typed command), this window is no longer a client, nothing was created')

      await c.linkTo({ id: sid })
      await waitFor('the workspace to be linked again', 15000, () => c.status === 'ready' && c.sessionId === sid && c.context.workspaceState.get('sessionId') === sid)
      const pty = await waitFor('a terminal to open after linking by ID', 15000, () => ptyList(c).find((p) => p.terminal && p.term && !p.closed))
      await waitFor('VS Code to show it', 5000, () => vscode.window.terminals.length === 1)
      await roundTrip(pty, 'relinked', 6, 6)
      say(`linked again by ID: ${short(pty.blockId)} opened and takes input; status bar: ${bar(c)}`)
    })

    await scenario(S, 'two terminals left open for phase 2', async () => {
      await baseline(S)
      const second = await ensureSecond(S)
      const markers = {}
      markers[S.firstBlock] = await roundTrip(S.first, 'final', 9, 9)
      markers[S.secondBlock] = await roundTrip(second, 'second', 4, 9)
      await waitFor('the restore list to hold both', 5000, () => savedIds(c).includes(S.firstBlock) && savedIds(c).includes(S.secondBlock))
      // What a window without saved state opens: the focused terminal of the session's active tab.
      const focused = core.panes(await other.call('session.view', { session_id: S.sessionId })).find((p) => p.inActiveWindow && p.focusedInWindow)
      const onDisk = stateIsOnDisk(c)
      if (onDisk) await sleep(2000) // the window is killed when this phase returns: give VS Code time to write the state
      fs.writeFileSync(HANDOFF, JSON.stringify({ sessionId: S.sessionId, blocks: savedIds(c), focused: focused ? focused.blockId : null, markers, stateOnDisk: onDisk }))
      say(`left open: ${savedIds(c).map(short).join(', ')}; focused in Rex: ${focused ? short(focused.blockId) : 'none'}; this window's workspaceState is ${onDisk ? 'on disk' : 'kept in memory by VS Code, as for every test window: the next launch starts without it'}`)
    })
  } finally {
    other.close()
  }
}

// --- phase 2 -----------------------------------------------------------------

async function phase2(S) {
  const c = S.c
  const before = JSON.parse(fs.readFileSync(HANDOFF, 'utf8'))
  let back = []
  await scenario(S, 'the reopened window is linked to its session again and gets a terminal back by itself', async () => {
    await waitFor('the workspace to be linked again', 20000, () => c.status === 'ready' && c.sessionId)
    assert.strictEqual(c.sessionId, before.sessionId, 'same session as last time')
    S.sessionId = c.sessionId
    await waitFor('a terminal from last time to come back by itself', 15000, () => before.blocks.some((id) => attachedPty(c, id)))
    if (c.creating) await c.creating // terminals are started one after another: let the last one be made
    await sleep(500)
    const came = before.blocks.filter((id) => c.ptys.has(id))
    await waitFor('every terminal that came back to attach', 15000, () => came.every((id) => attachedPty(c, id)))
    assert.strictEqual(c.ptys.size, came.length, 'no terminal that was not open last time')
    assert.strictEqual(vscode.window.terminals.length, came.length)
    for (const id of came) await waitFor(`the screen of ${short(id)} to be repainted with the earlier output`, 10000, () => c.ptys.get(id).recent.includes(before.markers[id]))
    if (came.length === before.blocks.length) {
      say(`restored: ${came.map(short).join(', ')} reopened without a click from the saved list, each screen shows its earlier output`)
    } else {
      // The saved state is gone (see the top of this file), so the saved list could not be used. If VS Code did have it
      // on disk, a missing terminal is a failure. Without it, the terminal that is focused in Rex is the one to open.
      assert.ok(!before.stateOnDisk, `the saved list was on disk, but only ${came.length} of ${before.blocks.length} terminals came back`)
      assert.deepStrictEqual(came, [before.focused], 'without saved state, the terminal that is focused in Rex opens')
      say(`reopened: no saved state in a test window, so the session was found again by autoLink (it has a terminal in this folder) and its focused terminal ${short(came[0])} opened without a click, the screen shows its earlier output (${before.markers[came[0]]}); the other terminal that was open (${before.blocks.filter((id) => !came.includes(id)).map(short).join(', ')}) could not come back`)
    }
    back = came
  })

  const other = (S.other = await outsider())
  try {
    await other.watchSession(before.sessionId)
    if (back.length < before.blocks.length) say('note: what restored terminals do to the size of their Rex terminals cannot be seen here, as nothing is restored from a saved list; see the two "viewer sizing" scenarios of phase 1')

    await scenario(S, 'session destroyed in Rex: terminals close, link forgotten', async () => {
      await other.call('session.destroy', { session_id: before.sessionId })
      await waitFor('the terminals to close and the link to be forgotten', 10000, () => c.ptys.size === 0 && vscode.window.terminals.length === 0 && !c.sessionId && !c.context.workspaceState.get('sessionId'))
      assert.deepStrictEqual(c.specs(), [], 'nothing left in the status bar')
      say('session destroyed in Rex: terminals closed, link forgotten, status bar empty')
    })
  } finally {
    other.close()
  }
}

// --- phase 3 -----------------------------------------------------------------

async function phase3(S) {
  const c = S.c
  const made = JSON.parse(fs.readFileSync(SAMENAME, 'utf8'))
  await scenario(S, 'same name, different folder: autoLink leaves the session alone and creates nothing', async () => {
    assert.strictEqual(c.wantedLabel(), made.label, 'the folder is named like the session')
    assert.strictEqual(c.autoLink(), true, 'autoLink is on')
    const here = fs.realpathSync(vscode.workspace.workspaceFolders[0].uri.fsPath)
    assert.ok(!core.isInside(here, made.cwd), 'the session\'s terminal is outside this folder')
    await waitFor('autoLink to decide', 20000, () => c.declined === true && c.status === 'idle')
    await c.run(() => undefined) // whatever was queued behind the decision has run
    await sleep(3000) // a wrong attach, or a session made by mistake, would show by now
    assert.strictEqual(c.sessionId, null, 'not attached to the session')
    assert.strictEqual(c.declined, true, 'and will not try again by itself')
    assert.strictEqual(c.context.workspaceState.get('sessionId'), undefined, 'no link was saved')
    assert.strictEqual(c.ptys.size, 0)
    assert.strictEqual(vscode.window.terminals.length, 0, 'no terminal was opened')
    assert.deepStrictEqual(c.specs(), [], 'nothing in the status bar')
    assert.strictEqual(c.items.length, 0)
    assert.strictEqual(c.link, null, 'no connection is held')
    say(`autoLink declined: session=${c.sessionId}, declined=${c.declined}, status=${c.status}, no terminal, empty status bar, no connection`)

    const other = await outsider()
    try {
      const sessions = (await other.call('session.list')).sessions || []
      const fresh = sessions.filter((s) => !made.sessions.includes(s.session_id))
      // A new session with a scratch label can only be the extension's. Others may be somebody else using Rex meanwhile: counted, not judged.
      assert.deepStrictEqual(fresh.filter((s) => /rexlink-test-same/.test(s.label)).map((s) => s.label), [], 'no session was created')
      assert.strictEqual(core.sessionsLabeled(sessions, made.label).length, 1, 'still exactly one session with that name')
      await other.watchSession(made.sessionId)
      const view = await other.call('session.view', { session_id: made.sessionId })
      assert.strictEqual(view.windows.length, 1, 'no tab was added to it')
      assert.deepStrictEqual(core.panes(view).map((p) => p.blockId), [made.blockId], 'nor a terminal')
      const proc = await other.blockCall(made.sessionId, made.blockId, 'process')
      // Compared by the terminal's own child process, which stays for the terminal's life; what is in the foreground changes while a shell starts.
      assert.strictEqual(proc.child.pid, made.pid, 'its program is the same process')
      assert.strictEqual(fs.realpathSync(proc.foreground.cwd), made.cwd, 'in the same directory')
      const clients = ((await other.call('client.list', { session_id: made.sessionId })).clients || []).filter((cl) => cl.info && cl.info.name === 'vscode-rex-tabs')
      assert.strictEqual(clients.length, 0, 'the extension is not attached to it')
      const size = await other.blockCall(made.sessionId, made.blockId, 'size')
      assert.strictEqual(`${size.columns}x${size.rows}`, `${made.size.columns}x${made.size.rows}`, 'its terminal was not resized')
      say(`from outside: one session named "${made.label}", unchanged (1 tab, 1 terminal, ${size.columns}x${size.rows}, owned by ${size.owner == null ? 'nobody' : short(size.owner)}), the extension is not attached; ${fresh.length} other new session(s) on the server meanwhile`)
    } finally {
      other.close()
    }
  })
}

exports.run = async function run() {
  fs.writeFileSync(OUT, '')
  fs.writeFileSync(EXT_LOG, '')
  try {
    const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === 'rex-tabs')
    assert.ok(ext, 'extension is loaded')
    const api = await ext.activate()
    assert.ok(api && api.controller, 'test hook is exposed in test mode')
    const S = { c: api.controller, NS: api.NS || 'rexTabs', startedAt: Date.now() }
    watchPtys(S.c)
    watchProfile(S)
    tapLog(S.c)
    say(`phase ${PHASE}: VS Code ${vscode.version}, extension ${ext.packageJSON.version}`)
    if (PHASE === '1') await phase1(S)
    else if (PHASE === '2') await phase2(S)
    else await phase3(S)
    if (failed.length) throw new Error(`${failed.length} scenario(s) failed: ${failed.join(' | ')}`)
    say('PASS')
  } catch (err) {
    say(`FAIL: ${err && err.stack ? err.stack : err}`)
    throw err
  }
}
