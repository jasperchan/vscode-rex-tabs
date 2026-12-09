'use strict'
/**
 * Extension-host test: runs inside a real VS Code window against a real Rex server.
 * VS Code loads this file through --extensionTestsPath and calls run(). See launch.js.
 *
 * Phase 1: a fresh workspace with autoLink on gets its own session and a terminal; typing reaches
 *          Rex and output comes back; a new tab opens; a tab closed in Rex closes here. Then: the
 *          Claude Code variable in new terminals, the actions the window declares, "rex open"
 *          with Remote Control off and on, bell and progress marks, notifications, a terminal
 *          hidden behind a file's tab, a program's status icon, a program that exits, flow control during a small
 *          flood, a split tab, the extension switched off and on again, a free terminal that comes to the
 *          front, terminals another client took that must stay with it, a dropped connection,
 *          and unlinking and linking again by ID.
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
 *
 * The Rex app attaches to every session by itself, this suite's included. So nothing here rings a
 * bell or prints a notification in a terminal: such events are handed to the controller as Rex
 * would send them (blockEvent), and "rex open" is aimed at this window with -C. Two variables add
 * the checks that may make the Rex app on the same computer react:
 *   REX_TABS_TEST_LIVE_EVENTS=1   a real bell, progress report and OSC 9 notification
 *   REX_TABS_TEST_OWNER_ROUTE=1   "rex open" without -C, which Rex sends to the terminal's owner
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
const TAG = process.env.REX_TABS_TEST_TAG ? `${process.env.REX_TABS_TEST_TAG}-` : '' // part of the scratch names, see launch.js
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
 * changing what the extension does with it. The two "restored terminals" scenarios report these notes.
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

/** Where VS Code's own emulator has its cursor, as [row, column], asked of the emulator itself (see emulatorSize). */
function emulatorCursor(pty) {
  return new Promise((resolve) => {
    const forward = pty.handleInput
    const done = (value) => {
      clearTimeout(timer)
      delete pty.handleInput
      resolve(value)
    }
    const timer = setTimeout(() => done(null), 5000)
    pty.handleInput = (data) => {
      const m = /\x1b\[(\d+);(\d+)R/.exec(data)
      if (m) done([Number(m[1]), Number(m[2])])
      else forward.call(pty, data)
    }
    pty._write.fire('\x1b[6n')
  })
}

/** The end of a terminal's `format` output as Rex itself has it. Read from the end, since all of it may not fit one reply. */
async function formatEnd(link, sessionId, blockId, args) {
  const first = await link.blockCall(sessionId, blockId, 'format', { ...args, max_bytes: 983040 })
  if (first.id === undefined || first.eof === true) return first.content || ''
  let offset = Math.max(Buffer.byteLength(first.content), first.total - 16384)
  let text = ''
  for (;;) {
    const part = await link.blockCall(sessionId, blockId, 'blob_read', { id: first.id, offset, max_bytes: 983040 })
    text += part.data
    if (part.eof !== false || !part.data) return text
    offset += Buffer.byteLength(part.data)
  }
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

/** Set one of the extension's settings in the user settings; undefined puts it back to its default. */
async function setSetting(S, key, value) {
  await vscode.workspace.getConfiguration().update(`${S.NS}.${key}`, value, vscode.ConfigurationTarget.Global)
  const want = value === undefined ? vscode.workspace.getConfiguration(S.NS).inspect(key).defaultValue : value
  await waitFor(`the setting ${key} to read ${JSON.stringify(want)}`, 5000, () => S.c.cfg(key) === want)
}

/**
 * Put a recorder in place of a member of one of the controller's two seams (c.opener, c.ui), so
 * that the test sees what the extension would have opened or shown, and nothing is. `answer` is
 * what the recorder returns, or a function that makes it; restore() puts the real member back.
 */
function record(obj, key, answer) {
  const real = obj[key]
  const calls = []
  obj[key] = (...args) => {
    calls.push(args)
    return typeof answer === 'function' ? answer(...args) : answer
  }
  return {
    calls,
    restore: () => {
      obj[key] = real
    },
  }
}

/**
 * client.perform, sent by the outside client to this window's own client ID, so the request can
 * reach no other client. Resolves with {res, took} or {err, took}.
 */
async function perform(S, action, args, extra) {
  const started = Date.now()
  try {
    const res = await S.other.call('client.perform', { client_id: S.c.link.clientId, action, args, ...(extra || {}) }, { timeoutMs: 8000 })
    return { res, took: Date.now() - started }
  } catch (err) {
    return { err, took: Date.now() - started }
  }
}

/**
 * Hand the controller a terminal's event as Rex would send it. Nothing is printed or rung in the
 * terminal, so the Rex app, which is attached to the same session, has nothing to react to.
 */
function blockEvent(S, blockId, name, data) {
  S.c.onEvent({ type: 'session_event', sessionId: S.sessionId, event: { type: 'block_event' }, blockId, name, data })
}

/** Close a tab in Rex that a scenario made for itself, and wait for its VS Code terminal to go. */
async function closeInRex(S, blockId) {
  await S.other.call('block.close', { session_id: S.sessionId, block_id: blockId }).catch(() => {})
  await waitFor(`the terminal of ${short(blockId)} to close`, 10000, () => !S.c.ptys.has(blockId) && !S.c.pane(blockId))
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
 * Sizing and ownership of restored terminals, observed and not asserted. `ids` are terminals that
 * were just restored into the same place (one editor group, or the panel), so all but one are
 * behind another. For each: what VS Code told it about its size, whether it attached as owner or
 * viewer, and what size and owner Rex reports. Then the ones behind are shown, and looked at again.
 * `behind` says in words where they were; `noneInFront` that not even one of them was visible.
 *
 * A restored tab takes its Rex terminal back if the terminal was this window's before and nobody
 * owns it now. For a tab VS Code has not laid out it does so without sending a size, so the
 * terminal is expected to keep the size it had until the tab is shown.
 */
async function observeRestoredSizing(S, when, ids, preset, { behind, noneInFront }) {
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
  say(`restored terminals (${when}): preset from outside to ${preset ? dims(preset) : '(nothing)'} with no owner; terminal tabs in order: ${tabs.map((t) => `"${t.label}" ${t.shown ? 'shown' : 'background'} in column ${t.column}`).join(', ') || 'none'}; active terminal: ${active ? short(active) : 'none'}`)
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
    say(`  => ${short(r.id)}, ${behind}: ${took ? 'took its Rex terminal back, as a tab does whose terminal was this window\'s before and is nobody\'s now' : 'DID NOT TAKE its Rex terminal back'}; the Rex terminal ${resized ? `WAS RESIZED to ${r.size.columns}x${r.size.rows}` : 'kept its size'}`)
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
    assert.strictEqual(c.view.label, `rexlink-test-${TAG}host`, 'session is named after the folder')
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

    await scenario(S, 'terminals made here carry the Claude Code variable', async () => {
      await baseline(S)
      // Typed is "${CLAUDE_CODE_AUTO_CONNECT_IDE:-unset}"; "tag=true" and "tag=unset" can only be the shell's output.
      const probe = async (pty, tag) => {
        pty.terminal.sendText(`echo ${tag}=\${CLAUDE_CODE_AUTO_CONNECT_IDE:-unset}`)
        const seen = await waitFor(`the shell of ${short(pty.blockId)} to print ${tag}=true or ${tag}=unset`, 15000, () => new RegExp(`${tag}=(true|unset)`).exec(pty.recent))
        return seen[1]
      }
      const made = []
      try {
        assert.strictEqual(c.cfg('claudeCode.autoConnect'), 'on', 'launch.js switched the setting on before the session was created')
        assert.strictEqual(await probe(S.first, 'aci1'), 'true', 'the terminal the session was created with has the variable')
        const tab = await newTab(S)
        made.push(tab.blockId)
        assert.strictEqual(await probe(tab, 'aci2'), 'true', 'a terminal made with New Tab has it')
        // "auto" sets it only where the Claude Code extension is installed, and this throwaway profile has no such extension.
        await setSetting(S, 'claudeCode.autoConnect', 'auto')
        assert.strictEqual(vscode.extensions.getExtension('anthropic.claude-code'), undefined, 'the Claude Code extension is not installed in the test profile')
        const plain = await newTab(S)
        made.push(plain.blockId)
        assert.strictEqual(await probe(plain, 'aci3'), 'unset', 'with "auto" and no Claude Code extension, a new terminal does not have it')
        await setSetting(S, 'claudeCode.autoConnect', 'off')
        assert.deepStrictEqual(Object.keys(c.blockOptions()), ['cwd'], 'with "off" a new terminal is given its directory and nothing else')
        say('Claude Code variable: set to true in the session\'s first terminal and in a new tab with the setting "on"; unset in a new tab with "auto", as the test profile has no Claude Code extension; not passed with "off"')
      } finally {
        await setSetting(S, 'claudeCode.autoConnect', 'on')
        for (const id of made) await closeInRex(S, id)
      }
    })

    await scenario(S, 'the window tells Rex which actions it offers, and Rex itself turns away every other', async () => {
      await baseline(S)
      const want = core.CLIENT_ACTIONS.map((a) => a.name)
      const inspected = await waitFor('the list of actions to reach the server', 5000, async () => {
        const res = await other.call('client.inspect', { client_id: c.link.clientId })
        return (res.actions || []).length ? res : null
      })
      assert.deepStrictEqual(inspected.actions.map((a) => a.name), want, 'client.inspect lists exactly the actions in core.CLIENT_ACTIONS')
      const info = inspected.client.info
      assert.strictEqual(info.label, `vscode:rexlink-test-${TAG}host`, 'the window is called vscode:<folder>')
      assert.strictEqual(info.label, c.clientLabel())
      assert.ok(!/\s/.test(info.label), 'a name with no space: the rex CLI prints it unquoted in its hints')
      assert.strictEqual(info.kind, 'other')
      const unknown = await perform(S, 'made.up.action', {})
      assert.ok(unknown.err, 'an action that was not declared is not performed')
      assert.strictEqual(unknown.err.code, 'not_supported', `got ${unknown.err.code}: ${unknown.err.message}`)
      assert.ok(/does not offer/.test(unknown.err.message), `the server's own words (${unknown.err.message})`)
      const wrong = await perform(S, 'client.url.open', { url: 5 })
      assert.ok(wrong.err, 'arguments of the wrong type are not performed')
      assert.strictEqual(wrong.err.code, 'bad_request', `got ${wrong.err.code}: ${wrong.err.message}`)
      say(`declared actions: ${want.join(', ')} as "${info.label}"; an undeclared name: ${unknown.err.code} after ${unknown.took} ms; a number for the url: ${wrong.err.code} after ${wrong.took} ms`)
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

    await scenario(S, 'rex open: refused while Remote Control is off; with it on, links reach the opener and local files open in the editor', async () => {
      await baseline(S)
      const me = c.link.clientId
      const folder = vscode.workspace.workspaceFolders[0].uri.fsPath
      const file = path.join(folder, 'open me #1.txt')
      const fileUrl = require('url').pathToFileURL(file).href
      const web = 'https://example.invalid/cb?code=a%2Fb&state=x#f'
      const offeredBefore = c.offeredRemoteControl
      const recorders = []
      const rec = (obj, key, answer) => {
        const r = record(obj, key, answer)
        recorders.push(r)
        return r
      }
      const isFile = (uri) => {
        try {
          return uri.scheme === 'file' && fs.realpathSync(uri.fsPath) === fs.realpathSync(file)
        } catch (_) {
          return false // some other document, or one that is not on disk
        }
      }
      /** Is the test file the editor in front? */
      const shown = () => !!vscode.window.activeTextEditor && isFile(vscode.window.activeTextEditor.document.uri)
      /** The editor tabs that show the test file, closed again so that later scenarios find the terminals in front. */
      const closeFile = async () => {
        const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputText && isFile(t.input.uri))
        if (tabs.length) await vscode.window.tabGroups.close(tabs)
      }
      const declined = (r, code, what) => {
        assert.ok(r.err, `${what}: not performed`)
        assert.strictEqual(r.err.code, code, `${what}: got ${r.err.code}: ${r.err.message}`)
        assert.ok(r.took < 3000, `${what}: answered at once (${r.took} ms), not left to time out`)
      }
      fs.writeFileSync(file, 'opened by the host test\n')
      try {
        // 1. Off, which is the default: refused at once, and nothing is opened.
        const external = rec(c.opener, 'external', true)
        const files = rec(c.opener, 'file', undefined)
        const offers = rec(c.ui, 'notify', undefined)
        assert.strictEqual(c.cfg('remoteControl'), false, 'Remote Control is off unless the person turns it on')
        for (const url of [web, fileUrl]) {
          const r = await perform(S, 'client.url.open', { url })
          declined(r, 'refused', `with Remote Control off, ${url.split(':')[0]}`)
          assert.ok(r.err.message.includes(`${S.NS}.remoteControl`), `the refusal names the setting (${r.err.message})`)
        }
        await sleep(200)
        assert.strictEqual(external.calls.length + files.calls.length, 0, 'nothing reached the opener')
        const asked = offers.calls.filter((a) => a.includes('Turn On'))
        assert.strictEqual(asked.length, offeredBefore ? 0 : 1, 'VS Code offers to turn the setting on once per window, however many requests are refused')
        say(`Remote Control off: a web link and a file both refused, the refusal names ${S.NS}.remoteControl, nothing opened${asked.length ? `; offered once: "${asked[0][0]}" [${asked[0].slice(1).join(' | ')}]` : ''}`)

        // 2. On.
        await setSetting(S, 'remoteControl', true)
        let r = await perform(S, 'client.url.open', { url: web })
        assert.ok(r.res, `a web link is performed (${r.err ? `${r.err.code}: ${r.err.message}` : ''})`)
        assert.strictEqual(r.res.performed_by, me, 'by this window')
        await waitFor('the opener to be given the link', 3000, () => external.calls.length === 1)
        assert.deepStrictEqual(external.calls, [[web]], 'the opener got the link once, as the very string that was sent')
        external.restore()
        // VS Code asks before it opens a domain it does not trust, and answers only when the person has: the request must not wait for that.
        const hung = rec(c.opener, 'external', () => new Promise(() => {}))
        r = await perform(S, 'client.url.open', { url: web })
        assert.ok(r.res && r.took < 3000, `answered at once though the opener never settles (${r.took} ms${r.err ? `, ${r.err.code}` : ''})`)
        assert.strictEqual(hung.calls.length, 1)
        hung.restore()
        c.linksWaiting.end() // that link never finishes: without this it would hold one of the three places for links VS Code is still busy with
        say(`Remote Control on: the web link reached the opener unchanged; with an opener that never settles the request was still answered after ${r.took} ms`)

        files.restore() // the real opener from here on: the file has to show in the editor
        r = await perform(S, 'client.url.open', { url: fileUrl }, { session_id: S.sessionId, block_id: S.firstBlock })
        assert.ok(r.res, `a local file is performed (${r.err ? `${r.err.code}: ${r.err.message}` : ''})`)
        await waitFor('the file to be the active editor', 5000, shown)
        say(`a file named "${path.basename(file)}", sent as ${fileUrl}: open in the editor after ${r.took} ms`)
        await closeFile()

        const quiet = [rec(c.opener, 'external', true), rec(c.opener, 'file', undefined)]
        const cases = [
          ['a file that does not exist', require('url').pathToFileURL(path.join(folder, 'no such file.txt')).href, 'internal'],
          ['a folder', require('url').pathToFileURL(folder).href, 'internal'],
          ['an ssh: link', 'ssh://host.example', 'refused'],
          ['a file on another computer', 'file://otherhost/x', 'refused'],
        ]
        const told = []
        for (const [what, url, code] of cases) {
          r = await perform(S, 'client.url.open', { url })
          declined(r, code, what)
          told.push(`${what}: ${r.err.code}`)
        }
        r = await perform(S, 'pane.split', {})
        declined(r, 'not_supported', 'an action this window does not offer')
        told.push(`pane.split: ${r.err.code}`)
        await sleep(200)
        assert.strictEqual(quiet[0].calls.length + quiet[1].calls.length, 0, 'none of them reached the opener')
        for (const q of quiet) q.restore()
        say(`declined, each at once and with nothing opened: ${told.join('; ')}`)

        // 3. The real CLI, typed in the terminal and aimed at this window with -C, so that it can reach no other client.
        const first = S.first
        const run = async (tag, command, want) => {
          await sleep(500) // the shell is back at its prompt: a line typed while it is still drawing one can lose its Enter
          first.terminal.sendText(`${command}; echo ${tag}-$?`)
          const seen = await waitFor(`"${tag}-<exit status>" after typing: ${command}`, 20000, () => new RegExp(`${tag}-(\\d+)`).exec(first.recent))
          assert.strictEqual(seen[1], String(want), `exit status of: ${command} (the terminal shows: ${JSON.stringify(first.recent.slice(-400))})`)
        }
        await run('rc-on', `rex --autostart=false -C ${me} -v open ./'open me #1.txt'`, 0)
        await waitFor('the file to be the active editor again', 5000, shown)
        await closeFile()
        say('typed in the terminal: rex -C <this window> -v open ./\'open me #1.txt\' exited 0 and the file opened in the editor')

        if (process.env.REX_TABS_TEST_OWNER_ROUTE === '1') {
          // Without -C, Rex asks the terminal's owner. Opt-in: were the owner another client, such as the Rex app, the file would open there.
          await roundTrip(first, 'own-for-open', 2, 3) // typing makes this window the owner
          await waitFor('this window to own the first terminal', 8000, async () => (await other.blockCall(S.sessionId, S.firstBlock, 'size')).owner === me)
          await run('rc-owner', "rex --autostart=false -v open ./'open me #1.txt'", 0)
          assert.ok(/the owner of block/.test(first.recent), `rex says it asked the terminal's owner (the terminal shows: ${JSON.stringify(first.recent.slice(-400))})`)
          await waitFor('the file to be the active editor', 5000, shown)
          await closeFile()
          say('opt-in: rex open without -C went to this window as the owner of the terminal')
        }

        await setSetting(S, 'remoteControl', false)
        await run('rc-off', `rex --autostart=false -C ${me} -v open ./'open me #1.txt'`, 1)
        assert.ok(first.recent.includes(`${S.NS}.remoteControl`), 'with the setting off, rex prints the refusal that names the setting')
        await sleep(500)
        assert.ok(!shown(), 'and the file is not opened')
        say('with Remote Control off again the same command exited 1 and printed the refusal')
      } finally {
        for (const r of recorders.reverse()) r.restore()
        await setSetting(S, 'remoteControl', undefined)
        await closeFile().catch(() => {})
        fs.rmSync(file, { force: true })
      }
    })

    await scenario(S, 'terminal events: marks appear and clear, other clients\' clicks are ignored', async () => {
      await baseline(S)
      const second = await ensureSecond(S)
      const id = second.blockId
      await vscode.commands.executeCommand(`${S.NS}.openPane`, S.firstBlock) // the first terminal in front, the second behind it
      await waitFor('the first terminal to be in front', 5000, () => c.activeBlock() === S.firstBlock)
      const text = () => barEntry(c, id).text
      assert.ok(!text().includes('$(bell)') && !text().includes('%'), `the entry starts without marks (${text()})`)

      blockEvent(S, id, 'bell', {})
      assert.ok(text().startsWith('$(bell)'), `a bell in a terminal that is not in front marks its entry (${text()})`)
      assert.ok(/rang the bell/.test(barEntry(c, id).tooltip), 'and its tooltip says so')
      const marked = text()
      await vscode.commands.executeCommand(`${S.NS}.openPane`, id)
      await waitFor('the mark to go once the terminal is in front', 5000, () => !text().includes('$(bell)'))
      // The command clears the mark itself, at once. VS Code brings the tab forward a moment later, and only then is the terminal looked at.
      await waitFor('the second terminal to be the active one, its tab in front', 5000, () => c.activeBlock() === id && c.inFront(second))
      blockEvent(S, id, 'bell', {})
      if (vscode.window.state.focused) assert.ok(!text().includes('$(bell)'), `a bell in the terminal the person is looking at marks nothing (${text()})`)
      else say('  (the test window does not have the focus, so a bell in the terminal in front is marked: not checked)')
      await vscode.commands.executeCommand(`${S.NS}.openPane`, id) // clears it, if the window was not focused
      say(`bell: "${marked}" while the terminal was behind another, "${text()}" once it was opened`)

      // A terminal another client owns is in use there. A mark it has goes when that client takes it, and its bell is not marked here.
      await vscode.commands.executeCommand(`${S.NS}.openPane`, S.firstBlock)
      await waitFor('the first terminal to be in front again', 5000, () => c.activeBlock() === S.firstBlock)
      blockEvent(S, id, 'bell', {})
      assert.ok(text().startsWith('$(bell)'), `marked again while it is behind another (${text()})`)
      await other.call('session.own_block', { session_id: S.sessionId, block_ids: [id], mode: 'take' })
      try {
        await waitFor('the mark to go when another client takes the terminal', 5000, () => second.owned === false && !text().includes('$(bell)'))
        blockEvent(S, id, 'bell', {})
        assert.ok(!text().includes('$(bell)'), `a bell in a terminal another client owns marks nothing here (${text()})`)
        say('bell: the mark went when another client took the terminal, and a bell while that client owned it marked nothing')
      } finally {
        await other.call('session.disown_block', { session_id: S.sessionId, block_ids: [id] })
        await waitFor('the window to see that the other client let go', 5000, () => second.owned !== false || second.ownerId !== other.clientId)
      }

      blockEvent(S, id, 'progress_report', { state: 'set', progress: 42 })
      assert.ok(text().includes('42%'), `a progress report shows as a percentage (${text()})`)
      const at42 = text()
      blockEvent(S, id, 'progress_report', { state: 'indeterminate' })
      assert.ok(text().includes('$(loading~spin)') && !text().includes('42%'), `progress without a number shows as a spinner (${text()})`)
      blockEvent(S, id, 'progress_report', { state: 'remove' })
      assert.ok(!text().includes('%') && !text().includes('$(loading~spin)'), `"remove" clears it (${text()})`)
      say(`progress: "${at42}", then "${text()}" after remove`)

      // A click on a link, or a selection made with the mouse, in another Rex client: that client acts on it, this window must not.
      const external = record(c.opener, 'external', true)
      const clipboard = record(c.ui, 'clipboardWrite', undefined)
      const notes = record(c.ui, 'notify', undefined)
      try {
        blockEvent(S, id, 'url_clicked', { url: 'https://example.invalid/' })
        blockEvent(S, id, 'selection_copied', { text: 'x' })
        blockEvent(S, S.firstBlock, 'url_clicked', { url: 'https://example.invalid/' })
        blockEvent(S, S.firstBlock, 'selection_copied', { text: 'x' })
        await sleep(300)
        assert.strictEqual(external.calls.length, 0, 'a link clicked in another client is not opened here')
        assert.strictEqual(clipboard.calls.length, 0, 'a selection made in another client is not copied here')
        assert.strictEqual(notes.calls.length, 0, 'and nothing is shown')
        say('url_clicked and selection_copied: nothing opened, copied or shown')
      } finally {
        external.restore()
        clipboard.restore()
        notes.restore()
      }

      if (process.env.REX_TABS_TEST_LIVE_EVENTS === '1') {
        // The real thing, printed in the terminal. Opt-in: the Rex app is attached to this session too and may ring or show something.
        await vscode.commands.executeCommand(`${S.NS}.openPane`, S.firstBlock)
        await waitFor('the first terminal to be in front', 5000, () => c.activeBlock() === S.firstBlock)
        second.terminal.sendText("printf '\\a'; printf '\\033]9;4;1;42\\007'")
        await waitFor('a real bell and a real progress report to mark the entry', 8000, () => text().startsWith('$(bell)') && text().includes('42%'))
        say(`opt-in, printed in the terminal: "${text()}"`)
        second.terminal.sendText("printf '\\033]9;4;0\\007'")
        await waitFor('the real "remove" to clear the progress', 8000, () => !text().includes('%'))
        await vscode.commands.executeCommand(`${S.NS}.openPane`, id)
        await waitFor('the mark to go once the terminal is in front', 5000, () => !text().includes('$(bell)'))
      }
    })

    await scenario(S, 'a notification a program asks for is shown once, by the window that owns its terminal', async () => {
      await baseline(S)
      const second = await ensureSecond(S)
      const first = S.first
      const id = S.firstBlock
      const owned = () => waitFor('this window to own the first terminal', 8000, async () => first.owned === true && (await other.blockCall(S.sessionId, id, 'size')).owner === c.link.clientId)
      await roundTrip(first, 'notify', 3, 3) // typing in it makes it this window's
      await owned()
      await vscode.commands.executeCommand(`${S.NS}.openPane`, second.blockId) // the first terminal is not the one being looked at
      await waitFor('the second terminal to be in front', 5000, () => c.activeBlock() === second.blockId)
      const notes = record(c.ui, 'notify', undefined)
      const notify = (data) => blockEvent(S, id, 'desktop_notification', data)
      try {
        const body = 'build finished\n[x](command:workbench.action.terminal.kill)'
        notify({ title: '', body })
        await sleep(300)
        assert.strictEqual(notes.calls.length, 1, 'one notification for one request')
        assert.deepStrictEqual(notes.calls[0], [core.notificationText(c.nameOf(id), '', body), 'Show Terminal'], 'with the cleaned text and a button')
        assert.ok(!notes.calls[0][0].includes(']('), 'nothing in it can be read as a link')
        say(`notification shown: ${JSON.stringify(notes.calls[0][0])} [${notes.calls[0].slice(1).join(' | ')}]`)

        await sleep(2100) // past the pause after the one just shown
        for (let i = 0; i < 20; i++) notify({ title: 'burst', body: `message ${i}` })
        await sleep(300)
        assert.strictEqual(notes.calls.length, 2, 'twenty in a burst show one')

        await other.call('session.own_block', { session_id: S.sessionId, block_ids: [id], mode: 'take' })
        await waitFor('the window to see that another client owns the terminal', 5000, () => first.owned === false)
        await sleep(2100)
        notify({ title: '', body: 'while another client owns the terminal' })
        await sleep(300)
        assert.strictEqual(notes.calls.length, 2, 'none for a terminal another client owns: that client shows it')
        await other.call('session.disown_block', { session_id: S.sessionId, block_ids: [id] })
        await roundTrip(first, 'notify-back', 4, 4)
        await owned()

        await setSetting(S, 'notifications', false)
        notify({ title: '', body: 'with the setting off' })
        await sleep(300)
        assert.strictEqual(notes.calls.length, 2, 'none with the setting off')
        await setSetting(S, 'notifications', undefined)
        say('notifications: one for one request, one for a burst of twenty, none while another client owned the terminal, none with the setting off')

        if (process.env.REX_TABS_TEST_LIVE_EVENTS === '1') {
          // The real thing. Opt-in: the Rex app is attached to this session too and may show a notification of its own.
          await sleep(2100)
          first.terminal.sendText("printf '\\033]9;rexlink-test\\007'")
          await waitFor('a real OSC 9 notification to be shown once', 8000, () => notes.calls.length === 3)
          await sleep(500)
          assert.strictEqual(notes.calls.length, 3, 'once')
          assert.ok(/rexlink-test$/.test(notes.calls[2][0]), notes.calls[2][0])
          say(`opt-in, printed in the terminal: ${JSON.stringify(notes.calls[2][0])}`)
        }
      } finally {
        notes.restore()
        await setSetting(S, 'notifications', undefined)
        await other.call('session.disown_block', { session_id: S.sessionId, block_ids: [id] }).catch(() => {})
      }
    })

    await scenario(S, 'the active terminal behind a file\'s tab is not being looked at: its bell is marked and its notification shown', async () => {
      await baseline(S)
      const first = S.first
      const id = S.firstBlock
      const file = path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'in front of the terminal.txt')
      const text = () => barEntry(c, id).text
      const isFile = (uri) => uri.scheme === 'file' && path.basename(uri.fsPath) === path.basename(file)
      const closeFile = async () => {
        const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputText && isFile(t.input.uri))
        if (tabs.length) await vscode.window.tabGroups.close(tabs)
      }
      const focused = () => vscode.window.state.focused === true
      const notes = record(c.ui, 'notify', undefined)
      fs.writeFileSync(file, 'a file the person turns to while a program works in the terminal\n')
      try {
        // The person works in the terminal: it is this window's own, its tab in front, and it is VS Code's active terminal.
        await vscode.commands.executeCommand(`${S.NS}.openPane`, id)
        await roundTrip(first, 'hidden', 5, 7)
        await waitFor('this window to own the first terminal', 8000, async () => first.owned === true && (await other.blockCall(S.sessionId, id, 'size')).owner === c.link.clientId)
        await waitFor('the first terminal to be the active one, its tab in front', 5000, () => c.activeBlock() === id && c.inFront(first))
        assert.ok(!text().includes('$(bell)'), `no mark to begin with (${text()})`)
        await sleep(2100) // past the pause after any notification an earlier scenario showed for this terminal

        // Then turns to a file in the same editor group. VS Code's active terminal is the one that had the focus last: still this one.
        await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false })
        await waitFor('the file\'s tab to be in front of the terminal\'s', 5000, () => !c.inFront(first) && !!vscode.window.activeTextEditor && isFile(vscode.window.activeTextEditor.document.uri))
        const active = c.activeBlock()
        say(`a file is in front of the terminal; VS Code's active terminal is ${active === id ? 'still that terminal' : active ? `another one (${short(active)})` : 'none'}; the window ${focused() ? 'has' : 'does not have'} the focus`)
        assert.strictEqual(c.lookedAt(id), false, 'a terminal behind a file\'s tab is not being looked at')
        blockEvent(S, id, 'bell', {})
        assert.ok(text().startsWith('$(bell)'), `its bell marks its entry (${text()})`)
        const body = 'finished while a file was in front'
        blockEvent(S, id, 'desktop_notification', { title: '', body })
        await sleep(300)
        assert.deepStrictEqual(notes.calls, [[core.notificationText(c.nameOf(id), '', body), 'Show Terminal']], 'and its notification is shown, once')
        // The window getting the focus (again) says nothing about a terminal that is still hidden.
        c.onWindowState({ focused: true })
        assert.ok(text().startsWith('$(bell)'), `the mark stays while the file is in front (${text()})`)
        const hidden = text()

        // Back to the terminal: its tab is in front again, without the active terminal having changed.
        await closeFile()
        await waitFor('the terminal\'s tab to be in front again', 5000, () => c.inFront(first))
        if (focused()) {
          await waitFor('the mark to go now that the terminal is looked at', 5000, () => !text().includes('$(bell)'))
          await sleep(2100) // past the pause after the notification just shown
          blockEvent(S, id, 'desktop_notification', { title: '', body: 'while the terminal is looked at' })
          await sleep(300)
          assert.strictEqual(notes.calls.length, 1, 'no notification while the person is looking at the terminal')
          say(`behind a file's tab: "${hidden}" and one notification; in front again: "${text()}" and none`)
        } else {
          say(`behind a file's tab: "${hidden}" and one notification (the test window does not have the focus, so what happens once the terminal is looked at again is not checked)`)
        }
      } finally {
        notes.restore()
        await closeFile().catch(() => {})
        fs.rmSync(file, { force: true })
        c.seen(id)
      }
    })

    await scenario(S, 'a program\'s status report shows as the tab\'s icon', async () => {
      await baseline(S)
      const first = S.first
      const id = S.firstBlock
      const text = () => barEntry(c, id).text
      const working = () => text().includes('$(sync~spin)')
      await waitFor(`the entry to show no "working" icon to begin with (${text()})`, 8000, () => !working())
      const before = text()
      // What Codex prints to tell the terminal it is working (OSC 7501), printed by a program of its own as Codex is one.
      // It changes a status record of this terminal and nothing else.
      first.terminal.sendText("sh -c 'printf \"\\033]7501;state=working:app=codex\\033\\134\"; sleep 3'")
      await waitFor('the entry to show the "working" icon', 8000, working)
      const during = text()
      assert.ok(/working/.test(barEntry(c, id).tooltip), 'and its tooltip says so')
      // Rex drops the record when the program that reported it has ended. Should it not, the program's own "done" report changes the icon.
      const dropped = await waitFor('the icon to go when the program has ended', 10000, () => !working()).then(
        () => true,
        () => false,
      )
      if (!dropped) {
        first.terminal.sendText("sh -c 'printf \"\\033]7501;state=done:app=codex\\033\\134\"'")
        await waitFor('the icon to change after a "done" report', 8000, () => !working())
      }
      say(`status report: "${before}", then "${during}" while the program said it was working, then "${text()}" ${dropped ? 'once the program had ended' : 'after a "done" report (Rex kept the record when the program ended)'}`)
    })

    await scenario(S, 'flow control: the emulator acknowledges what it is given, a flood stays bounded, and reopening the pane paints only the history VS Code keeps', async () => {
      await baseline(S)
      const tab = await newTab(S)
      const id = tab.blockId
      const mib = (n) => (n / 1048576).toFixed(2)
      await roundTrip(tab, 'flow-before', 3, 7)
      // 1. The paint is followed by a query to VS Code's emulator. Its answer comes back through handleInput and is taken out there.
      const first = await waitFor('VS Code\'s emulator to answer the query that follows the paint', 10000, () => (tab.term.flow && tab.term.flow.proven ? tab.term.flow : null))
      assert.ok(first.marks >= 1 && first.acks >= 1 && first.unacked < first.every + 65536, JSON.stringify(first))
      say(`acknowledgement: ${first.marks} query(ies) written to VS Code's emulator, ${first.acks} answered; ${first.unacked} bytes not yet acknowledged`)
      // 2. A small flood: 150,000 lines, about 12 MiB. The limits are lowered to what the emulator is behind by
      // whenever output comes faster than about 40 MiB/s (it answers 6-7 ms after a write at the earliest), so
      // that the flood passes them on any machine that prints that fast.
      const flow = tab.term._flow
      flow.high = 262144
      flow.low = 65536
      flow.every = 32768
      const lines = 150000
      const t0 = Date.now()
      tab.terminal.sendText(` yes ${'x'.repeat(78)} | head -n ${lines}; echo flow-end-$((6*7))`)
      await waitFor('the end of the flood to show in the terminal', 60000, () => tab.recent.includes('flow-end-42'))
      const took = Date.now() - t0
      const f = await waitFor('the emulator to have acknowledged the flood', 30000, () => {
        const now = tab.term.flow
        return now.state === 'flowing' && now.unacked < now.every + 65536 ? now : null
      })
      assert.ok(f.written > 4 * 1048576 || f.droppedBytes > 0, `the flood went through this terminal (${JSON.stringify(f)})`)
      assert.ok(f.holds + f.drops >= 1, `the limit was reached at least once (${JSON.stringify(f)})`)
      assert.ok(f.peak <= flow.high + 1048576 + 65536, `never more than the limit and what one paint may add waited in VS Code: at most ${mib(f.peak)} MiB`)
      assert.ok(f.acks >= 5, 'acknowledgements kept coming')
      say(`flood of ${lines} lines in ${took} ms: at most ${mib(f.peak)} MiB unacknowledged (limit ${mib(flow.high)} MiB), ${f.marks} queries, ${f.acks} answers, held ${f.holds} time(s), given up holding ${f.stalls} time(s), skipped ${mib(f.droppedBytes)} MiB in ${f.drops} stretch(es), repainted ${f.repaints} time(s)`)
      // No answer of the emulator was typed into the shell, and the view ends where Rex's own copy does.
      const text = await formatEnd(other, S.sessionId, id, { format: 'text', trim: true })
      assert.ok(/flow-end-42/.test(text), 'Rex shows the end of the flood')
      assert.ok(!/\$y|\[\?2\d{6}/.test(text.split('flow-end-42').pop()), `nothing of an acknowledgement reached the shell: ${JSON.stringify(text.slice(-200))}`)
      const vt = await formatEnd(other, S.sessionId, id, { format: 'vt', extra_cursor: true })
      const at = [...vt.slice(-400).matchAll(/\x1b\[(\d+);(\d+)H/g)].pop()
      const drawn = await emulatorCursor(tab)
      assert.ok(at && drawn, 'both cursors are known')
      assert.deepStrictEqual(drawn, [Number(at[1]), Number(at[2])], 'VS Code\'s emulator has its cursor where Rex has it')
      say(`after the flood: cursor at row ${drawn[0]}, column ${drawn[1]} in VS Code's emulator and in Rex; the shell got no stray input`)
      // 3. Close the tab and open the pane again: it now has far more history than VS Code keeps.
      const keeps = vscode.workspace.getConfiguration('terminal.integrated').get('scrollback')
      const whole = (await other.blockCall(S.sessionId, id, 'format', { format: 'vt', max_bytes: 4096 })).total
      tab.terminal.dispose()
      await waitFor('the tab to close', 10000, () => !c.ptys.has(id))
      await vscode.commands.executeCommand(`${S.NS}.openPane`, id)
      const again = await waitFor('the pane to be open again and painted', 15000, () => {
        const p = attachedPty(c, id)
        return p && p.term.lastPaint && p.recent.includes('flow-end-42') ? p : null
      })
      const paint = again.term.lastPaint
      assert.strictEqual(again.term.historyLines, keeps, 'the stream is told how much history VS Code keeps')
      assert.ok(whole > 4 * 1048576, `Rex holds much more than that (${mib(whole)} MiB as escape sequences)`)
      assert.ok(paint.bytes < 600000 && paint.bytes < whole / 8, `the paint is ${paint.bytes} bytes`)
      await waitFor('the emulator to have drawn the paint', 10000, () => again.term.flow.proven)
      const vtNow = await formatEnd(other, S.sessionId, id, { format: 'vt', extra_cursor: true })
      const atNow = [...vtNow.slice(-400).matchAll(/\x1b\[(\d+);(\d+)H/g)].pop()
      const drawnNow = await emulatorCursor(again)
      assert.deepStrictEqual(drawnNow, [Number(atNow[1]), Number(atNow[2])], 'the cursor is where Rex has it')
      await roundTrip(again, 'flow-after', 5, 9) // it still takes input
      say(`reopened: Rex has ${mib(whole)} MiB of screen and history for it, VS Code keeps ${keeps} lines, the paint was ${paint.bytes} bytes; cursor at row ${drawnNow[0]}, column ${drawnNow[1]} as in Rex, typing works`)
      // 4. The stream ends and the tab opens another, as after a dropped connection. The emulator is the same one,
      // so the new stream is told from the start that it answers, and need not wait to see it.
      const ended = again.term
      const pace = again.pace
      let knownFromTheStart = null
      again.pace = function (term) {
        pace.call(this, term)
        knownFromTheStart = term.flow.proven
      }
      ended._ws.close(1000, 'host test')
      await waitFor('the tab to open a new stream', 15000, () => again.term && again.term !== ended && knownFromTheStart !== null)
      delete again.pace
      assert.strictEqual(knownFromTheStart, true, 'the new stream starts as one whose emulator is known to answer')
      await waitFor('the new stream to be painted and acknowledged', 10000, () => again.term.lastPaint && again.term.flow.acks >= 1)
      await roundTrip(again, 'flow-again', 4, 11)
      say(`stream ended and reopened in the same tab: flow control was on from its first byte (${again.term.flow.acks} answer(s) since), typing works`)
      await other.call('block.close', { session_id: S.sessionId, block_id: id })
      await waitFor('the tab to close again', 10000, () => !c.ptys.has(id) && !c.pane(id))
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
      await scenario(S, 'sizing and ownership of terminals restored into one editor group (observed, not asserted)', () =>
        observeRestoredSizing(S, 'switched on again', S.restored, PRESET, { behind: 'in a background tab since the next terminal was restored over it' }),
      )
    }

    await scenario(S, 'sizing and ownership of terminals restored into a closed panel (observed, not asserted)', async () => {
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
        await observeRestoredSizing(S, 'restored into the panel, which was closed', ids, PRESET, { behind: 'in the panel, which was closed when it was restored and has not been opened since', noneInFront: true })
      } finally {
        // Back to terminals in the editor area, for the scenarios that follow.
        await setLocation(undefined)
        await offAndOn(() => vscode.commands.executeCommand('workbench.action.closePanel'))
        S.first = c.ptys.get(S.firstBlock)
      }
    })

    await scenario(S, 'a free terminal that comes to the front becomes this window\'s', async () => {
      await baseline(S)
      const me = c.link.clientId
      const who = (owner) => (owner == null ? 'nobody' : owner === me ? 'this window' : `another client (${short(owner)})`)
      // A terminal this window never had: the other client makes it, then lets go of it. (One this window had owned
      // before would not do: Rex hands a terminal that is given up to the client that claimed it before.)
      const block = { flavor: core.SHELL_FLAVOR, options: { cwd: vscode.workspace.workspaceFolders[0].uri.fsPath } }
      const res = await other.call('session.new_window', { session_id: S.sessionId, focus: false, layout: { block } })
      const id = res.block_ids && res.block_ids[0]
      assert.ok(id, 'Rex made the tab')
      try {
        await other.blockCall(S.sessionId, id, 'resize', PRESET)
        await other.call('session.disown_block', { session_id: S.sessionId, block_ids: [id] })
        const size = () => other.blockCall(S.sessionId, id, 'size')
        await waitFor('nobody to own the new terminal', 5000, async () => (await size()).owner == null)
        await waitFor('the window to list it', 8000, () => c.pane(id) && barEntry(c, id))
        c.openPane(id, { background: true }) // as a restore opens a tab: without the focus, and without taking the terminal
        const pty = await waitFor('its tab to open and attach', 15000, () => attachedPty(c, id))
        await sleep(1500) // long enough for VS Code to lay the tab out and for anything that would take the terminal to have done so
        let now = await size()
        say(`a tab opened without the focus on a terminal nobody owns: ${now.columns}x${now.rows} owned by ${who(now.owner)}; VS Code ${c.activeBlock() === id ? 'made it the active terminal' : 'left another terminal active'}`)
        if (now.owner !== me) {
          assert.strictEqual(now.owner == null, true, `no third client has it (${who(now.owner)})`)
          // Another terminal in front first, so that this one can come to the front.
          await vscode.commands.executeCommand(`${S.NS}.openPane`, S.firstBlock)
          await waitFor('the first terminal to be in front', 5000, () => c.activeBlock() === S.firstBlock)
          await sleep(500)
          now = await size()
          assert.strictEqual(now.owner == null, true, `behind another tab it is still nobody's (${who(now.owner)})`)
          // To the front by VS Code's own doing, as a click on its tab is: not through the extension's command, which
          // takes a terminal whoever owns it. Terminal.show names the terminal to bring forward; a command such as
          // "Focus Next Terminal" would leave it to VS Code which terminal is next.
          pty.terminal.show(false)
          await waitFor('the terminal to be the active one', 5000, () => c.activeBlock() === id)
        }
        now = await waitFor('this window to own the terminal now that its tab is in front', 8000, async () => {
          const s2 = await size()
          return s2.owner === me ? s2 : null
        })
        await waitFor('the tab to know it', 3000, () => pty.owned === true)
        say(`in front: ${short(id)} is ${now.columns}x${now.rows}, owned by ${who(now.owner)}, with nothing typed and no status bar entry clicked`)
      } finally {
        await closeInRex(S, id)
      }
    })

    await scenario(S, 'a terminal another client took stays with it when its tab is laid out for the first time', async () => {
      await baseline(S)
      const me = c.link.clientId
      const who = (owner) => (owner == null ? 'nobody' : owner === me ? 'this window' : owner === other.clientId ? 'the other client' : `a third client (${short(owner)})`)
      const block = { flavor: core.SHELL_FLAVOR, options: { cwd: vscode.workspace.workspaceFolders[0].uri.fsPath } }
      const res = await other.call('session.new_window', { session_id: S.sessionId, focus: false, layout: { block } })
      const id = res.block_ids && res.block_ids[0]
      assert.ok(id, 'Rex made the tab')
      try {
        const size = () => other.blockCall(S.sessionId, id, 'size')
        await other.blockCall(S.sessionId, id, 'resize', PRESET)
        await other.call('session.disown_block', { session_id: S.sessionId, block_ids: [id] })
        await waitFor('nobody to own the new terminal', 5000, async () => (await size()).owner == null)
        await waitFor('the window to list it', 8000, () => c.pane(id) && barEntry(c, id))
        // Its tab goes into the panel while the panel is closed, as a restore does it: VS Code does not lay such a tab out.
        await vscode.commands.executeCommand('workbench.action.closePanel')
        c.openPane(id, { background: true, panel: true })
        const pty = await waitFor('its tab to open and attach', 15000, () => attachedPty(c, id))
        await sleep(1500) // VS Code may make the new terminal its active one. If it does, the window takes the terminal, which nobody owns: at once, and without a size.
        let now = await size()
        say(`a tab opened in the closed panel on a terminal nobody owned: ${now.columns}x${now.rows} owned by ${who(now.owner)}; VS Code ${c.activeBlock() === id ? 'made it the active terminal' : 'left another terminal active'}; the tab ${pty.sized() ? 'has a size' : 'has not been laid out'}`)
        assert.ok(now.owner == null || now.owner === me, `it is nobody's still, or this window's (${who(now.owner)})`)
        if (!pty.sized()) assert.strictEqual(`${now.columns}x${now.rows}`, dims(PRESET), 'and a tab that has no size changed none, whether or not the window took the terminal')
        // Now another client takes it. Whatever this window meant to do with it before is void.
        await other.call('session.own_block', { session_id: S.sessionId, block_ids: [id], mode: 'take' })
        await waitFor('the window to see that another client owns it', 5000, () => pty.owned === false)
        // The person opens the panel to look at it: VS Code lays the tab out for the first time. Nothing is typed or clicked in the status bar.
        pty.terminal.show(true)
        await waitFor('VS Code to lay the tab out', 8000, () => pty.sized())
        await sleep(1500) // anything that would take the terminal has done so by now
        now = await size()
        assert.strictEqual(now.owner, other.clientId, `looking at the tab does not take the terminal from the other client (${who(now.owner)})`)
        assert.strictEqual(`${now.columns}x${now.rows}`, dims(PRESET), 'nor resize it')
        say(`laid out for the first time while another client owned it: ${short(id)} is still ${now.columns}x${now.rows} and ${who(now.owner)}'s`)
      } finally {
        await closeInRex(S, id)
        await vscode.commands.executeCommand('workbench.action.closePanel')
      }
    })

    await scenario(S, 'connection drop: a terminal another client takes while the window is away stays with it', async () => {
      await baseline(S)
      const second = await ensureSecond(S)
      const id = second.blockId
      const size = () => other.blockCall(S.sessionId, id, 'size')
      await vscode.commands.executeCommand(`${S.NS}.openPane`, id) // asked for by hand: it is this window's own, and its tab is laid out
      await waitFor('this window to own the second terminal, at its tab\'s size', 8000, async () => {
        const now = await size()
        return second.sized() && second.owned === true && now.owner === c.link.clientId && now.columns === second.dims.columns && now.rows === second.dims.rows
      })
      const old = c.link
      try {
        old._ws._socket.destroy() // cut, with no close frame
        await waitFor('the window to notice', 3000, () => c.status === 'unreachable')
        // While the window is away the person carries on in that terminal from another client.
        await other.call('session.own_block', { session_id: S.sessionId, block_ids: [id], mode: 'take' })
        await other.blockCall(S.sessionId, id, 'resize', PRESET)
        await waitFor('the extension to reconnect by itself', 20000, () => c.status === 'ready' && c.link && c.link !== old && !c.link.closed && c.sessionId === S.sessionId)
        await waitFor('the second terminal to reattach and hear who owns it', 15000, () => attachedPty(c, id) && second.owned !== undefined)
        await sleep(1500) // anything that would take the terminal back has done so by now
        let now = await size()
        assert.strictEqual(now.owner, other.clientId, 'the reconnected window leaves the terminal with the client that took it meanwhile')
        assert.strictEqual(`${now.columns}x${now.rows}`, dims(PRESET), 'at that client\'s size')
        assert.strictEqual(second.owned, false)
        // Bringing its tab to the front is not typing in it.
        await vscode.commands.executeCommand(`${S.NS}.openPane`, S.firstBlock)
        await waitFor('the first terminal to be in front', 5000, () => c.activeBlock() === S.firstBlock)
        second.terminal.show(false)
        await waitFor('the second terminal to be the active one', 5000, () => c.activeBlock() === id)
        await sleep(1500)
        now = await size()
        assert.strictEqual(now.owner, other.clientId, 'and bringing its tab to the front does not take it either')
        assert.strictEqual(`${now.columns}x${now.rows}`, dims(PRESET))
        say(`taken by another client while the window was reconnecting: ${short(id)} stayed ${now.columns}x${now.rows} and that client's, after the reconnect and after its tab came to the front`)
        // Typing does.
        await roundTrip(second, 'mine-again', 4, 7)
        await waitFor('typing to make it this window\'s again', 8000, async () => second.owned === true && (await size()).owner === c.link.clientId)
      } finally {
        await other.call('session.disown_block', { session_id: S.sessionId, block_ids: [id] }).catch(() => {}) // the other client leaves the line for it
      }
    })

    await scenario(S, 'connection drop: warning in the status bar, reconnects by itself, terminals reattach as this window\'s own, none is duplicated', async () => {
      await baseline(S)
      await ensureSecond(S)
      const ids = ptyList(c)
        .filter((p) => p.terminal && !p.closed)
        .map((p) => p.blockId)
      await waitFor('every open terminal to be attached', 10000, () => ids.every((id) => attachedPty(c, id)))
      await roundTrip(S.first, 'before-drop', 2, 2) // typing makes the first terminal this window's, if it was not
      await waitFor('this window to own the first terminal', 8000, async () => S.first.owned === true && (await other.blockCall(S.sessionId, S.firstBlock, 'size')).owner === c.link.clientId)
      const drops = [
        ['closed with a close frame (1001)', (link) => link._ws.close(1001, 'host test')],
        ['socket cut without a close frame', (link) => link._ws._socket.destroy()],
      ]
      for (const [n, [how, drop]] of drops.entries()) {
        const old = c.link
        const oldId = old.clientId
        const mine = ids.filter((id) => c.ptys.get(id).owned === true) // the terminals this window owns before the drop
        assert.ok(mine.includes(S.firstBlock), 'the first terminal is this window\'s before the drop')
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
        // The new connection is a new client to Rex, which owns nothing. The window takes back what was its own, before anything is typed.
        assert.notStrictEqual(c.link.clientId, oldId, 'the new connection has a new client ID')
        for (const id of mine) {
          await waitFor(`${short(id)} to be this window's again under its new client ID, with nothing typed`, 8000, async () => (await other.blockCall(S.sessionId, id, 'size')).owner === c.link.clientId)
        }
        // And it tells Rex again which actions it offers.
        const actions = await waitFor('the new connection to list its actions', 5000, async () => {
          const list = (await other.call('client.inspect', { client_id: c.link.clientId })).actions || []
          return list.length ? list.map((a) => a.name) : null
        })
        assert.deepStrictEqual(actions, core.CLIENT_ACTIONS.map((a) => a.name), 'the reconnected window lists its actions again')
        await roundTrip(S.first, `drop${n + 1}`, 7, 7 + n) // typing works again
        await sleep(1500) // a duplicate would have appeared by now
        assert.strictEqual(vscode.window.terminals.length, count, 'no second VS Code terminal appears')
        assert.strictEqual(c.ptys.size, ids.length, 'and the extension tracks no extra one')
        const size = await other.blockCall(S.sessionId, S.firstBlock, 'size')
        say(`connection ${how}: warning after ${warned} ms ("${tooltip}"), reconnected after ${reconnected} ms as a new client, ${ids.length} terminals reattached, ${mine.length} of them this window's again before anything was typed, its actions listed again, typing works, still ${count} VS Code terminals; first terminal ${size.columns}x${size.rows} owned by ${size.owner === c.link.clientId ? 'this window' : size.owner == null ? 'nobody' : `another client (${short(size.owner)})`}`)
      }
      // The reply to the declaration holds warnings about the person's own key bindings ("unknown action"). None of it may show up.
      assert.ok(!/unknown action/i.test(fs.readFileSync(EXT_LOG, 'utf8')), 'the extension logged nothing from the reply to its declaration')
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
      assert.strictEqual(((await other.call('session.list')).sessions || []).filter((s) => s.label.startsWith(`rexlink-test-${TAG}host`)).length, 1, 'and no session was made in its place')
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
    if (back.length < before.blocks.length) say('note: what restored terminals do to the size of their Rex terminals cannot be seen here, as nothing is restored from a saved list; see the two "sizing and ownership of terminals restored" scenarios of phase 1')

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
      assert.deepStrictEqual(fresh.filter((s) => s.label.includes(`rexlink-test-${TAG}same`)).map((s) => s.label), [], 'no session was created')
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
