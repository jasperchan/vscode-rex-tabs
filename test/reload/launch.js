'use strict'
/**
 * Real-lifecycle test: node test/reload/launch.js
 *
 * Opens a throwaway VS Code profile with the extension and the driver in test/reload/driver, both
 * loaded from source and with real storage, and checks from outside, through the Rex server:
 *   1. after "Reload Window" the three terminals that were open, and typed in, come back;
 *   2. a restored terminal does not take a pane away from another client that owns it, and the
 *      window owns again, with nothing typed, the panes that were its own before the reload;
 *   3. typing into a restored terminal reaches its pane, and makes this window the one in use;
 *   4. after "Restart Extension Host" there are still exactly three terminals, all live. Before
 *      anything is typed the window owns again the panes no other client has a claim on, and
 *      leaves alone the one Rex handed back to the client that had taken it earlier.
 * Needs a running local Rex server. Creates and removes its own session, "rexlink-test-reload"
 * ("rexlink-test-<word>-reload" with REX_TABS_TEST_TAG=<word>, so that two checkouts can run it at once).
 * VSCODE_BIN overrides the editor binary (default: the macOS app).
 */
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const rexlink = require('../../rexlink.js')
const core = require('../../core.js')

const ROOT = path.join(__dirname, '..', '..')
const BIN = process.env.VSCODE_BIN || '/Applications/Visual Studio Code.app/Contents/MacOS/Code'
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-tabs-reload-'))
const LABEL = `rexlink-test-${process.env.REX_TABS_TEST_TAG ? process.env.REX_TABS_TEST_TAG + '-' : ''}reload`
const WORKSPACE = path.join(DIR, LABEL)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const short = (id) => String(id).slice(-6)
const results = []
const check = (name, ok, detail) => {
  results.push(ok)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
}

function socketPath() {
  return core.resolveSocket({ setting: '', platform: process.platform, env: process.env, home: os.homedir(), uid: process.getuid && process.getuid(), exists: (p) => fs.existsSync(p) }).path
}

async function removeSessions(link) {
  for (const s of (await link.call('session.list')).sessions || []) {
    if (s.label !== LABEL) continue
    await link.watchSession(s.session_id)
    await link.call('session.destroy', { session_id: s.session_id })
  }
}

async function waitForFile(name, ms) {
  const until = Date.now() + ms
  while (!fs.existsSync(path.join(DIR, name))) {
    if (Date.now() > until) throw new Error(`the driver never reached "${name}"`)
    await sleep(200)
  }
}

async function state(link, sessionId) {
  const view = await link.call('session.view', { session_id: sessionId })
  const out = []
  for (const p of core.panes(view)) {
    const size = await link.paneCall(sessionId, p.paneId, 'size')
    const text = (await link.paneCall(sessionId, p.paneId, 'format', { format: 'text', trim: true })).content || ''
    out.push({ paneId: p.paneId, cols: size.columns, rows: size.rows, owner: size.owner, text })
  }
  return out
}

const describe = (blocks, me) => blocks.map((b) => `${short(b.paneId)} ${b.cols}x${b.rows} ${b.owner == null ? 'nobody' : b.owner === me ? 'outside client' : 'VS Code'}`).join(', ')

/**
 * The clients attached to the session that are VS Code windows running the extension. A window is
 * a new client after every reload. Rex goes on listing a client whose connection was cut for about
 * a minute, as "lost": that is the window before, not one that is there.
 */
async function windows(link, sessionId) {
  const clients = (await link.call('client.list', { session_id: sessionId })).clients || []
  return clients.filter((cl) => cl.info && cl.info.name === 'vscode-rex-tabs' && cl.connection_state !== 'lost').map((cl) => cl.client_id)
}

/** Look at the session until `settled(blocks, windows)` holds, for at most `ms`. Returns the last look either way. */
async function lookUntil(link, sessionId, ms, settled) {
  const until = Date.now() + ms
  for (;;) {
    const blocks = await state(link, sessionId)
    const vs = await windows(link, sessionId)
    if (settled(blocks, vs) || Date.now() > until) return { blocks, vs }
    await sleep(300)
  }
}

;(async () => {
  fs.mkdirSync(WORKSPACE, { recursive: true })
  fs.mkdirSync(path.join(DIR, 'user-data', 'User'), { recursive: true })
  fs.writeFileSync(
    path.join(DIR, 'user-data', 'User', 'settings.json'),
    JSON.stringify({ 'rexTabs.autoLink': 'on', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'window.restoreWindows': 'none', 'workbench.startupEditor': 'none', 'security.workspace.trust.enabled': false, 'extensions.autoUpdate': false }, null, 2),
  )
  const link = await rexlink.connect({ socketPath: socketPath(), clientName: 'rex-tabs-reload-test' })
  let child
  try {
    await removeSessions(link)
    child = spawn(
      BIN,
      [`--extensionDevelopmentPath=${ROOT}`, `--extensionDevelopmentPath=${path.join(__dirname, 'driver')}`, `--user-data-dir=${path.join(DIR, 'user-data')}`, `--extensions-dir=${path.join(DIR, 'extensions')}`, '--skip-welcome', '--skip-release-notes', '--disable-updates', '--new-window', WORKSPACE],
      { env: { ...process.env, REX_TABS_TEST_DIR: DIR }, stdio: 'ignore' },
    )

    // 1: three terminals open. Take the second pane over from here, as another Rex client would.
    await waitForFile('ready1', 90000)
    const session = ((await link.call('session.list')).sessions || []).find((s) => s.label === LABEL)
    if (!session) throw new Error('the extension did not create the session')
    await link.watchSession(session.session_id)
    const before = await state(link, session.session_id)
    check('three panes exist before the reload', before.length === 3, describe(before, link.clientId))
    const windowBefore = await windows(link, session.session_id)
    const taken = before[1].paneId
    // The driver typed in each terminal, so all three panes are the window's own. The two that stay so are the ones it has to own again after the reload.
    const kept = before.filter((b) => b.paneId !== taken && windowBefore.includes(b.owner))
    check('before the reload the window owns the panes it typed in', windowBefore.length === 1 && before.every((b) => windowBefore.includes(b.owner)), describe(before, link.clientId))
    await link.call('session.own_block', { session_id: session.session_id, block_ids: [taken], mode: 'take' })
    await link.paneCall(session.session_id, taken, 'resize', { columns: 97, rows: 31 })
    await sleep(500) // the window hears of the new owner and notes it in its saved list
    fs.writeFileSync(path.join(DIR, 'go1'), '')

    // 2: after the reload, with nothing typed and nothing clicked. The window is a new client to Rex now.
    await waitForFile('ready2', 60000)
    const ownedBy = (blocks, vs, ids) => ids.length > 0 && ids.every((id) => blocks.some((b) => b.paneId === id && b.owner != null && b.owner !== link.clientId && vs.includes(b.owner)))
    const keptIds = kept.map((b) => b.paneId)
    const after = await lookUntil(link, session.session_id, 10000, (blocks, vs) => ownedBy(blocks, vs, keptIds))
    const reloaded = after.blocks
    const mine = reloaded.find((b) => b.paneId === taken)
    check('a restored terminal leaves a pane owned by another client alone', !!mine && mine.owner === link.clientId && mine.cols === 97 && mine.rows === 31, describe(reloaded, link.clientId))
    check('the window is a new client after the reload', after.vs.length === 1 && !windowBefore.includes(after.vs[0]), `${after.vs.length} window client(s)`)
    check('after the reload the window owns again the panes that were its own, with nothing typed', keptIds.length === 2 && ownedBy(reloaded, after.vs, keptIds), describe(reloaded, link.clientId))
    fs.writeFileSync(path.join(DIR, 'go2'), '')

    // 3: typed into each restored terminal
    await waitForFile('ready3', 60000)
    const typed = await state(link, session.session_id)
    // A pane the window took back keeps the size it had, or gets the size of its terminal in this window. Before the
    // reload a terminal behind another one can hold an older size (from before its editor group was split), so the
    // sizes are compared with what typing in the terminal gives. What must never appear is a size from neither.
    const sizeOk = kept.every((was) => {
      const then = reloaded.find((b) => b.paneId === was.paneId)
      const own = typed.find((b) => b.paneId === was.paneId)
      return !!then && ((then.cols === was.cols && then.rows === was.rows) || (!!own && then.cols === own.cols && then.rows === own.rows))
    })
    check('and taking them back left each at the size it had or at its terminal\'s own size', sizeOk, `before: ${describe(kept, link.clientId)}; after the reload: ${describe(reloaded.filter((b) => keptIds.includes(b.paneId)), link.clientId)}; after typing: ${describe(typed.filter((b) => keptIds.includes(b.paneId)), link.clientId)}`)
    check('typing into each restored terminal reaches its pane', typed.every((b, i) => new RegExp(`^after-reload-${i + 1}$`, 'm').test(b.text)), typed.map((b, i) => `${i + 1}: ${/^after-reload-\d$/m.test(b.text) ? 'yes' : 'no'}`).join(', '))
    const retaken = typed.find((b) => b.paneId === taken)
    check('typing in a terminal makes this window the pane\'s owner again', !!retaken && retaken.owner != null && retaken.owner !== link.clientId, describe(typed, link.clientId))
    fs.writeFileSync(path.join(DIR, 'go3'), '')

    // 4: after the extension host restart, before anything is typed. Every pane was the window's own when it
    // restarted. When an owner's connection ends, Rex passes its pane to the connected client that claimed it
    // most recently before: for the pane taken in step 1 that is this client, which never gave its claim up.
    // The other two have no such client and are nobody's, so the window takes those back.
    await waitForFile('ready4', 60000)
    const untyped = await lookUntil(link, session.session_id, 10000, (blocks, vs) => ownedBy(blocks, vs, keptIds))
    check('after an extension host restart the window owns again the panes no other client has a claim on, with nothing typed', keptIds.length === 2 && ownedBy(untyped.blocks, untyped.vs, keptIds), describe(untyped.blocks, link.clientId))
    const handedBack = untyped.blocks.find((b) => b.paneId === taken)
    check('and leaves alone the pane Rex handed back to the client that had taken it before', !!handedBack && handedBack.owner === link.clientId, describe(untyped.blocks, link.clientId))
    fs.writeFileSync(path.join(DIR, 'go4'), '')

    // 5: typed into each terminal after the restart
    await waitForFile('ready5', 60000)
    const restarted = await state(link, session.session_id)
    check('after an extension host restart, typing still reaches every pane', restarted.every((b, i) => new RegExp(`^after-restart-${i + 1}$`, 'm').test(b.text)), restarted.map((b, i) => `${i + 1}: ${/^after-restart-\d$/m.test(b.text) ? 'yes' : 'no'}`).join(', '))

    const log = fs.readFileSync(path.join(DIR, 'driver.log'), 'utf8')
    const counts = [...log.matchAll(/^-- (.*)\n {3}terminals: (.*)$/gm)].map((m) => [m[1], m[2] === '(none)' ? 0 : m[2].split(' | ').length, m[2]])
    for (const [title, n, names] of counts) check(`three terminal tabs: ${title}`, n === 3, names)
    check('the driver ran every stage without a timeout or error', !/TIMEOUT|DRIVER ERROR/.test(log) && counts.length === 4, `${counts.length} snapshots`)
    // which tabs are in which editor group, at each snapshot (the marker for the tab in front is left out)
    const layouts = log.split(/^-- /m).slice(1).map((part) => [part.split('\n')[0], part.split('\n').filter((l) => /^ {3}group \d+ tabs:/.test(l)).map((l) => l.trim().replace(/\*/g, '')).join('; ')])
    const [first, ...later] = layouts
    check('before the reload one terminal sits in a second editor group', !!first && /group 1 tabs: [^;]*\|[^;]*; group 2 tabs: \S/.test(first[1]), first ? first[1] : 'no snapshot')
    // By the number of tabs in each group, not by their names: a terminal is named after the program in its pane,
    // which at the moment of a snapshot can be a command that is still running.
    const shape = (layout) => layout.replace(/tabs: ([^;]*)/g, (_, tabs) => `${tabs.trim() === '(none)' ? 0 : tabs.split('|').length} tab(s)`)
    for (const [title, layout] of later) check(`tabs are in the same editor groups: ${title}`, shape(layout) === shape(first[1]), layout)
    console.log('\n' + log.trim())
  } catch (err) {
    check('the run completed', false, err.message)
    const f = path.join(DIR, 'driver.log')
    if (fs.existsSync(f)) console.log('\n' + fs.readFileSync(f, 'utf8').trim())
  } finally {
    if (child) child.kill('SIGTERM')
    await sleep(1500)
    await removeSessions(link).catch((err) => console.log(`cleanup failed: ${err.message}`))
    link.close()
    if (process.env.KEEP_LOGS) {
      const { execFileSync } = require('child_process')
      try {
        console.log('\n--- extension log\n' + execFileSync('find', [path.join(DIR, 'user-data', 'logs'), '-name', 'Rex.log', '-exec', 'cat', '{}', '+']).toString())
      } catch (_) {
        console.log('(no extension log)')
      }
    }
    fs.rmSync(DIR, { recursive: true, force: true })
  }
  const ok = results.length > 0 && results.every(Boolean)
  console.log(ok ? '\nRELOAD TEST PASS' : '\nRELOAD TEST FAIL')
  process.exit(ok ? 0 : 1)
})()
