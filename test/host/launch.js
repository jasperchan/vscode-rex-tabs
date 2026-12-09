'use strict'
/**
 * Runs the extension-host test (run.js) in a throwaway VS Code profile: node test/host/launch.js
 * Needs a running local Rex server. Creates and removes its own Rex sessions, whose labels start
 * with "rexlink-test-host" or "rexlink-test-same"; no other session is touched.
 *
 *   phase 1, 2: the workspace …/rexlink-test-host, opened twice. VS Code keeps a test window's
 *               storage in memory, so phase 2 starts without the workspaceState of phase 1 (see
 *               run.js). Between the two, who owns the session's terminals is reported.
 *   phase 3:    the workspace …/rexlink-test-samename, after a session of that name was made whose
 *               only terminal is in another directory.
 *
 * VSCODE_BIN overrides the editor binary (default: the macOS app).
 * REX_TABS_TEST_KEEP=<directory> keeps each phase's log, and what the extension logged, there.
 *
 * The Rex app attaches to every session by itself, these included. By default nothing here can
 * make it react: bells, progress reports and notifications are handed to the extension directly,
 * and "rex open" is aimed at the test window. Two variables, passed on to run.js, add the checks
 * that can (see run.js):
 *   REX_TABS_TEST_LIVE_EVENTS=1   a real bell, progress report and OSC 9 notification in a terminal
 *   REX_TABS_TEST_OWNER_ROUTE=1   "rex open" without -C, which Rex sends to the terminal's owner
 *
 * REX_TABS_TEST_TAG=<word> puts the word into the names of the scratch folders, and so of the sessions
 * ("rexlink-test-<word>-host", "rexlink-test-<word>-samename"): two checkouts can then run this test
 * against one Rex server at the same time without removing each other's sessions.
 */
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const rexlink = require('../../rexlink.js')
const core = require('../../core.js')

const ROOT = path.join(__dirname, '..', '..')
const BIN = process.env.VSCODE_BIN || '/Applications/Visual Studio Code.app/Contents/MacOS/Code'
const KEEP = process.env.REX_TABS_TEST_KEEP || ''
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-tabs-host-'))
// The extension can name a session "<folder>" or "<parent>/<folder>": both start with a scratch prefix here.
const TAG = process.env.REX_TABS_TEST_TAG ? `${process.env.REX_TABS_TEST_TAG}-` : ''
const WORKSPACE = path.join(DIR, `rexlink-test-${TAG}host-parent`, `rexlink-test-${TAG}host`)
const WORKSPACE_SAMENAME = path.join(DIR, `rexlink-test-${TAG}same-parent`, `rexlink-test-${TAG}samename`)
const ELSEWHERE = path.join(DIR, 'elsewhere')
const SCRATCH_PREFIXES = [`rexlink-test-${TAG}host`, `rexlink-test-${TAG}same`]
const TIMEOUT_MS = { 1: 300000, 2: 120000, 3: 90000 }

const isScratch = (label) => typeof label === 'string' && SCRATCH_PREFIXES.some((p) => label.startsWith(p))
const short = (id) => String(id).replace(/^(\w+):.*(.{6})$/, '$1:…$2')

async function waitFor(ms, cond) {
  const until = Date.now() + ms
  for (;;) {
    let value
    try {
      value = await cond()
    } catch (_) {
      value = false
    }
    if (value) return value
    if (Date.now() > until) return null
    await new Promise((r) => setTimeout(r, 100))
  }
}

function runPhase(phase, workspace) {
  return new Promise((resolve) => {
    const args = [
      `--extensionDevelopmentPath=${ROOT}`,
      `--extensionTestsPath=${path.join(__dirname, 'run.js')}`,
      `--user-data-dir=${path.join(DIR, 'user-data')}`,
      `--extensions-dir=${path.join(DIR, 'extensions')}`,
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--new-window',
      workspace,
    ]
    const child = spawn(BIN, args, { env: { ...process.env, REX_TABS_TEST_DIR: DIR, REX_TABS_TEST_PHASE: String(phase) }, stdio: 'ignore' })
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS[phase])
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: -1, signal: null, error: err })
    })
  })
}

function connectOutside() {
  const socket = core.resolveSocket({ setting: '', platform: process.platform, env: process.env, home: os.homedir(), uid: process.getuid && process.getuid(), exists: (p) => fs.existsSync(p) })
  return rexlink.connect({ socketPath: socket.path, clientName: 'rex-tabs-host-test' })
}

async function removeTestSessions() {
  const link = await connectOutside()
  try {
    for (const s of (await link.call('session.list')).sessions || []) {
      if (!isScratch(s.label)) continue
      await link.watchSession(s.session_id)
      await link.call('session.destroy', { session_id: s.session_id })
      console.log(`removed leftover test session ${s.session_id} ("${s.label}")`)
    }
  } finally {
    link.close()
  }
}

/** The labels of the scratch sessions that exist right now. */
async function scratchSessions() {
  const link = await connectOutside()
  try {
    return ((await link.call('session.list')).sessions || []).filter((s) => isScratch(s.label)).map((s) => s.label)
  } finally {
    link.close()
  }
}

/**
 * Between phase 1 and phase 2 no window is open, so nobody should own the session's terminals any
 * more. Reported only; nothing is changed.
 */
async function reportOwners() {
  const handoff = JSON.parse(fs.readFileSync(path.join(DIR, 'handoff.json'), 'utf8'))
  const link = await connectOutside()
  try {
    await link.watchSession(handoff.sessionId)
    for (const blockId of handoff.blocks) {
      const size = () => link.blockCall(handoff.sessionId, blockId, 'size')
      const free = await waitFor(5000, async () => ((await size()).owner == null ? true : null))
      const s = await size()
      console.log(`between phases: ${short(blockId)} is ${s.columns}x${s.rows}, ${free ? 'owned by nobody now that the window is closed' : `STILL OWNED by ${short(s.owner)} five seconds after the window closed`}`)
    }
  } finally {
    link.close()
  }
}

/** For phase 3: a session labelled like that phase's folder, whose only terminal is in another directory. */
async function makeSameNameSession() {
  const label = path.basename(WORKSPACE_SAMENAME)
  const link = await connectOutside()
  try {
    const res = await link.call('session.create', { label, initial_windows: [{ layout: { block: { flavor: core.SHELL_FLAVOR, options: { cwd: ELSEWHERE } } } }] })
    const sessionId = res.session_id
    const blockId = res.initial_windows[0].block_ids[0]
    await link.watchSession(sessionId)
    const want = fs.realpathSync(ELSEWHERE)
    const proc = await waitFor(15000, async () => {
      const p = await link.blockCall(sessionId, blockId, 'process')
      return p.foreground && p.foreground.cwd && fs.realpathSync(p.foreground.cwd) === want ? p : null
    })
    if (!proc) throw new Error(`the shell of the "${label}" session did not start in ${want}`)
    const size = await link.blockCall(sessionId, blockId, 'size')
    const sessions = ((await link.call('session.list')).sessions || []).map((s) => s.session_id)
    fs.writeFileSync(path.join(DIR, 'samename.json'), JSON.stringify({ sessionId, blockId, label, cwd: want, pid: proc.child.pid, size: { columns: size.columns, rows: size.rows, owner: size.owner == null ? null : size.owner }, sessions }))
    console.log(`made the session "${label}" (${sessionId}) with its only terminal in ${want}`)
  } finally {
    link.close()
  }
}

function keep() {
  if (!KEEP) return
  try {
    fs.mkdirSync(KEEP, { recursive: true })
    for (const name of fs.readdirSync(DIR)) if (/\.(log|json)$/.test(name)) fs.copyFileSync(path.join(DIR, name), path.join(KEEP, name))
  } catch (err) {
    console.log(`could not keep the logs: ${err.message}`)
  }
}

;(async () => {
  for (const d of [WORKSPACE, WORKSPACE_SAMENAME, ELSEWHERE, path.join(DIR, 'user-data', 'User')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(
    path.join(DIR, 'user-data', 'User', 'settings.json'),
    // claudeCode.autoConnect "on": the test profile has no Claude Code extension, so the default, "auto", would set nothing.
    JSON.stringify({ 'rexTabs.autoLink': 'on', 'rexTabs.claudeCode.autoConnect': 'on', 'terminal.integrated.defaultProfile.osx': 'Rex', 'terminal.integrated.defaultProfile.linux': 'Rex', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'window.restoreWindows': 'none', 'workbench.startupEditor': 'none', 'extensions.autoUpdate': false }, null, 2),
  )
  let ok = true
  const phase = async (n, workspace) => {
    const res = await runPhase(n, workspace)
    const read = (name) => (fs.existsSync(path.join(DIR, name)) ? fs.readFileSync(path.join(DIR, name), 'utf8') : '')
    const log = read(`phase${n}.log`) || '(no log written: the test never started)\n'
    process.stdout.write(log)
    const passed = res.code === 0 && /^PASS$/m.test(log)
    console.log(`phase ${n}: ${passed ? 'passed' : 'FAILED'} (exit ${res.code}${res.signal ? ', ' + res.signal : ''}${res.error ? ', ' + res.error.message : ''})`)
    if (!passed) {
      ok = false
      const ext = read(`phase${n}.ext.log`).trimEnd().split('\n').slice(-80)
      if (ext.length && ext[0]) console.log(`what the extension logged in phase ${n} (last ${ext.length} lines):\n  ${ext.join('\n  ')}`)
    }
    keep()
    return passed
  }
  try {
    await removeTestSessions()
    await phase(1, WORKSPACE)
    if (fs.existsSync(path.join(DIR, 'handoff.json'))) {
      await reportOwners()
      await phase(2, WORKSPACE)
    } else {
      ok = false
      console.log('phase 2: NOT RUN (phase 1 left nothing to reopen)')
    }
    // Phase 3 stands by itself: a failure above does not stop it.
    await removeTestSessions()
    await makeSameNameSession()
    await phase(3, WORKSPACE_SAMENAME)
  } catch (err) {
    ok = false
    console.log(`the launcher failed: ${err && err.stack ? err.stack : err}`)
  } finally {
    await removeTestSessions().catch((err) => console.log(`cleanup failed: ${err.message}`))
    const left = await scratchSessions().catch((err) => [`(could not list sessions: ${err.message})`])
    console.log(`scratch sessions left: ${left.length ? left.join(', ') : 'none'}`)
    if (left.length) ok = false
    keep()
    fs.rmSync(DIR, { recursive: true, force: true })
  }
  console.log(ok ? 'HOST TEST PASS' : 'HOST TEST FAIL')
  process.exit(ok ? 0 : 1)
})()
