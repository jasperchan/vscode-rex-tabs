'use strict'
/**
 * Real-lifecycle test: node test/reload/launch.js
 *
 * Opens a throwaway VS Code profile with the extension and the driver in test/reload/driver, both
 * loaded from source and with real storage, and checks from outside, through the Rex server:
 *   1. after "Reload Window" the three terminals that were open come back;
 *   2. a restored tab does not take a terminal away from another client that owns it;
 *   3. typing into a restored tab reaches its terminal, and makes this window the one in use;
 *   4. after "Restart Extension Host" there are still exactly three tabs, all live.
 * Needs a running local Rex server. Creates and removes its own session, "rexlink-test-reload".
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
const WORKSPACE = path.join(DIR, 'rexlink-test-reload')
const LABEL = 'rexlink-test-reload'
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
    const size = await link.blockCall(sessionId, p.blockId, 'size')
    const text = (await link.blockCall(sessionId, p.blockId, 'format', { format: 'text', trim: true })).content || ''
    out.push({ blockId: p.blockId, cols: size.columns, rows: size.rows, owner: size.owner, text })
  }
  return out
}

const describe = (blocks, me) => blocks.map((b) => `${short(b.blockId)} ${b.cols}x${b.rows} ${b.owner == null ? 'nobody' : b.owner === me ? 'outside client' : 'VS Code'}`).join(', ')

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

    // 1: three terminals open. Take the second one over from here, as another Rex client would.
    await waitForFile('ready1', 90000)
    const session = ((await link.call('session.list')).sessions || []).find((s) => s.label === LABEL)
    if (!session) throw new Error('the extension did not create the session')
    await link.watchSession(session.session_id)
    const before = await state(link, session.session_id)
    check('three Rex terminals exist before the reload', before.length === 3, describe(before, link.clientId))
    const taken = before[1].blockId
    await link.call('session.own_block', { session_id: session.session_id, block_ids: [taken], mode: 'take' })
    await link.blockCall(session.session_id, taken, 'resize', { columns: 97, rows: 31 })
    fs.writeFileSync(path.join(DIR, 'go1'), '')

    // 2: after the reload
    await waitForFile('ready2', 60000)
    const reloaded = await state(link, session.session_id)
    const mine = reloaded.find((b) => b.blockId === taken)
    check('a restored tab leaves a terminal owned by another client alone', !!mine && mine.owner === link.clientId && mine.cols === 97 && mine.rows === 31, describe(reloaded, link.clientId))
    fs.writeFileSync(path.join(DIR, 'go2'), '')

    // 3: typed into each restored tab
    await waitForFile('ready3', 60000)
    const typed = await state(link, session.session_id)
    check('typing into each restored tab reaches its Rex terminal', typed.every((b, i) => new RegExp(`^after-reload-${i + 1}$`, 'm').test(b.text)), typed.map((b, i) => `${i + 1}: ${/^after-reload-\d$/m.test(b.text) ? 'yes' : 'no'}`).join(', '))
    const retaken = typed.find((b) => b.blockId === taken)
    check('typing in a tab makes this window the terminal\'s owner again', !!retaken && retaken.owner != null && retaken.owner !== link.clientId, describe(typed, link.clientId))
    fs.writeFileSync(path.join(DIR, 'go3'), '')

    // 4: after the extension host restart
    await waitForFile('ready4', 60000)
    const restarted = await state(link, session.session_id)
    check('after an extension host restart, typing still reaches every terminal', restarted.every((b, i) => new RegExp(`^after-restart-${i + 1}$`, 'm').test(b.text)), restarted.map((b, i) => `${i + 1}: ${/^after-restart-\d$/m.test(b.text) ? 'yes' : 'no'}`).join(', '))

    const log = fs.readFileSync(path.join(DIR, 'driver.log'), 'utf8')
    const counts = [...log.matchAll(/^-- (.*)\n {3}terminals: (.*)$/gm)].map((m) => [m[1], m[2] === '(none)' ? 0 : m[2].split(' | ').length, m[2]])
    for (const [title, n, names] of counts) check(`three terminal tabs: ${title}`, n === 3, names)
    check('the driver ran every stage without a timeout or error', !/TIMEOUT|DRIVER ERROR/.test(log) && counts.length === 4, `${counts.length} snapshots`)
    // which tabs are in which editor group, at each snapshot (the marker for the tab in front is left out)
    const layouts = log.split(/^-- /m).slice(1).map((part) => [part.split('\n')[0], part.split('\n').filter((l) => /^ {3}group \d+ tabs:/.test(l)).map((l) => l.trim().replace(/\*/g, '')).join('; ')])
    const [first, ...later] = layouts
    check('before the reload one terminal sits in a second editor group', !!first && /group 1 tabs: [^;]*\|[^;]*; group 2 tabs: \S/.test(first[1]), first ? first[1] : 'no snapshot')
    for (const [title, layout] of later) check(`tabs are in the same editor groups: ${title}`, layout === first[1], layout)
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
