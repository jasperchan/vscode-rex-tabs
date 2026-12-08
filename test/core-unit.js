'use strict'
// Unit tests for core.js. Run with: node test/core-unit.js
const assert = require('assert')
const path = require('path')
const core = require('../core')

const tests = []
const test = (name, fn) => tests.push([name, fn])

const block = (id, label) => ({ block_id: id, label: label || 'shell', creator_name: core.TERMINAL_CREATOR, flavor: core.SHELL_FLAVOR })
const VIEW = {
  session_id: 'session:s',
  label: 'api',
  active_window_id: 'window:b',
  windows: [
    { window_id: 'window:a', label: 'Window 1e1cc254', focused_block_id: 'block:1', layers: [{ kind: 'tiled', blocks: [block('block:1')] }] },
    {
      window_id: 'window:b',
      label: 'servers',
      focused_block_id: 'block:3',
      layers: [
        { kind: 'tiled', blocks: [block('block:2'), block('block:3', 'logs')] },
        { kind: 'floating', blocks: [{ block_id: 'block:x', label: 'files', creator_name: 'com.superlogical.fs' }] },
      ],
    },
  ],
}

test('socketFromAddress reads unix:// addresses, plain paths and ~', () => {
  assert.strictEqual(core.socketFromAddress('unix:///Users/a/Library/Application%20Support/rex/server.sock'), '/Users/a/Library/Application Support/rex/server.sock')
  assert.strictEqual(core.socketFromAddress('/run/rex/server.sock'), '/run/rex/server.sock')
  assert.strictEqual(core.socketFromAddress('~/x/server.sock', '/home/a'), '/home/a/x/server.sock')
  assert.strictEqual(core.socketFromAddress('  '), null)
  assert.strictEqual(core.socketFromAddress('relative/server.sock'), null)
  assert.strictEqual(core.socketFromAddress('ssh://host'), null)
  assert.strictEqual(core.socketFromAddress('https://host:7777'), null)
  assert.strictEqual(core.socketFromAddress('unix://%E0%A4%A'), null)
  assert.strictEqual(core.socketFromAddress(undefined), null)
})

test('socketCandidates per platform', () => {
  assert.deepStrictEqual(core.socketCandidates({ platform: 'darwin', env: {}, home: '/Users/a' }), ['/Users/a/Library/Application Support/rex/server.sock'])
  assert.deepStrictEqual(core.socketCandidates({ platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1000' }, home: '/home/a', uid: 1000 }), [
    '/run/user/1000/rex/server.sock',
    '/home/a/.local/state/rex/run/server.sock',
  ])
  assert.deepStrictEqual(core.socketCandidates({ platform: 'linux', env: { REX_RUNTIME_DIR: '/tmp/r', XDG_STATE_HOME: '/s' }, home: '/home/a', uid: 7 }), [
    '/tmp/r/server.sock',
    '/run/user/7/rex/server.sock',
    '/s/rex/run/server.sock',
  ])
  assert.deepStrictEqual(core.socketCandidates({ platform: 'freebsd', env: {}, home: '/home/a' }), ['/home/a/.local/state/rex/run/server.sock'])
  assert.deepStrictEqual(core.socketCandidates({ platform: 'win32', env: {}, home: 'C:\\Users\\a' }), [])
  // REX_SERVER in the environment comes first; a remote address there is ignored
  assert.strictEqual(core.socketCandidates({ platform: 'darwin', env: { REX_SERVER: 'unix:///tmp/s.sock' }, home: '/Users/a' })[0], '/tmp/s.sock')
  assert.strictEqual(core.socketCandidates({ platform: 'darwin', env: { REX_SERVER: 'ssh://box' }, home: '/Users/a' }).length, 1)
})

test('resolveSocket: setting wins, else the first candidate that exists', () => {
  const base = { platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1' }, home: '/home/a', uid: 1 }
  assert.deepStrictEqual(core.resolveSocket({ ...base, setting: '', exists: (p) => p.includes('.local') }), { path: '/home/a/.local/state/rex/run/server.sock', found: true, source: 'default' })
  assert.deepStrictEqual(core.resolveSocket({ ...base, setting: '', exists: () => false }), { path: '/run/user/1/rex/server.sock', found: false, source: 'default' })
  assert.deepStrictEqual(core.resolveSocket({ ...base, setting: 'unix:///x/y.sock', exists: () => true }), { path: '/x/y.sock', found: true, source: 'setting', invalid: false })
  assert.strictEqual(core.resolveSocket({ ...base, setting: 'tcp://1.2.3.4:1', exists: () => true }).invalid, true)
  assert.strictEqual(core.resolveSocket({ platform: 'win32', env: {}, home: 'C:\\', setting: '', exists: () => false }).path, null)
})

test('panes lists terminal blocks in tab order and skips other block kinds', () => {
  const ps = core.panes(VIEW)
  assert.deepStrictEqual(ps.map((p) => p.blockId), ['block:1', 'block:2', 'block:3'])
  assert.deepStrictEqual(ps.map(core.paneNumber), ['1', '2.1', '2.2'])
  assert.strictEqual(ps[0].windowLabel, '') // the server's default label is not a name
  assert.strictEqual(ps[1].windowLabel, 'servers')
  assert.deepStrictEqual(ps.map((p) => p.focusedInWindow), [true, false, true])
  assert.deepStrictEqual(ps.map((p) => p.inActiveWindow), [false, true, true])
  assert.deepStrictEqual(core.panes(null), [])
  assert.deepStrictEqual(core.panes({ windows: [{ window_id: 'w', layers: null }] }), [])
})

test('programName and programState', () => {
  assert.strictEqual(core.programName({ foreground: { name: '2.1.339', argv0: 'claude' } }), 'claude')
  assert.strictEqual(core.programName({ foreground: { name: 'zsh', argv0: '-zsh' } }), 'zsh')
  assert.strictEqual(core.programName({ foreground: { name: 'node', argv0: '/opt/homebrew/bin/node' } }), 'node')
  // a program that is a script is named after the script Rex reports, not after its interpreter
  assert.strictEqual(core.programName({ foreground: { name: 'node', argv0: 'node', script: '/Users/a/.nvm/versions/node/v20.18.0/bin/codex' } }), 'codex')
  assert.strictEqual(core.programName({ foreground: { name: 'node', argv0: 'node', script: '/opt/tool/dist/server.mjs' } }), 'server')
  assert.strictEqual(core.programName({ foreground: { name: 'python3.12', argv0: 'python3', script: '/srv/app/manage.py' } }), 'manage')
  assert.strictEqual(core.programName({ foreground: { name: 'node', argv0: 'node', script: '/srv/app/index.js' } }), 'node') // a script name that says nothing
  assert.strictEqual(core.programName({ foreground: { name: 'node', argv0: 'node' } }), 'node')
  assert.strictEqual(core.programName({ foreground: { name: 'login', argv0: 'login' } }), '')
  assert.strictEqual(core.programName({ foreground: null }), '')
  assert.strictEqual(core.programName(null), '')
  assert.strictEqual(core.programState({ records: [{ state: 'idle' }, { state: 'working' }] }), 'working')
  assert.strictEqual(core.programState({ records: [{ state: 'working' }, { state: 'blocked' }] }), 'blocked')
  assert.strictEqual(core.programState({ records: [{ state: 'something-new' }] }), 'idle')
  assert.strictEqual(core.programState(null), 'idle')
})

test('paneName: a named tab, then the program, then a named pane', () => {
  const [one, two, three] = core.panes(VIEW)
  assert.strictEqual(core.paneName(one, { program: 'claude' }), 'claude')
  assert.strictEqual(core.paneName(one, {}), 'shell')
  assert.strictEqual(core.paneName(two, { program: 'zsh' }), 'zsh') // a split tab: its panes go by program
  assert.strictEqual(core.paneName(three, {}), 'logs')
  assert.strictEqual(core.paneName({ ...one, windowLabel: 'build' }, { program: 'make' }), 'build')
  assert.strictEqual(core.paneName(undefined, { program: 'vim' }), 'vim')
  assert.strictEqual(core.paneName(undefined, undefined), 'shell')
})

test('labels: cleaning, templates and collisions', () => {
  assert.strictEqual(core.cleanLabel('  a\tb\u0007  '), 'a b')
  assert.strictEqual(core.cleanLabel('--flag'), 'flag')
  assert.strictEqual(core.cleanLabel('x'.repeat(300)).length, 128)
  assert.strictEqual(core.expandLabel('${workspaceFolderBasename}', 'api', 'work'), 'api')
  assert.strictEqual(core.expandLabel('code/${workspaceFolderBasename}', 'api', 'work'), 'code/api')
  assert.strictEqual(core.expandLabel('${parentFolderBasename}/${workspaceFolderBasename}', 'api', 'work'), 'work/api')
  assert.strictEqual(core.expandLabel('', 'api', 'work'), 'api')
  assert.strictEqual(core.expandLabel('   ', '-rf', ''), 'rf')
  assert.strictEqual(core.expandLabel('${workspaceFolderBasename}', '', ''), 'workspace')
  assert.strictEqual(core.distinctLabel('api', ['web', 'docs'], 'work'), 'api')
  assert.strictEqual(core.distinctLabel('api', ['API'], 'work'), 'work/api')
  assert.strictEqual(core.distinctLabel('api', ['api', 'Work/Api'], 'work'), 'api 2')
  assert.strictEqual(core.distinctLabel('api', ['api', 'api 2'], ''), 'api 3')
  assert.deepStrictEqual(core.sessionsLabeled([{ label: 'API', session_id: '1' }, { label: 'web', session_id: '2' }, null], 'api').map((s) => s.session_id), ['1'])
})

test('isInside and plain', () => {
  assert.strictEqual(core.isInside('/a/b', '/a/b'), true)
  assert.strictEqual(core.isInside('/a/b', path.join('/a/b', 'c', 'd')), true)
  assert.strictEqual(core.isInside('/a/b', '/a/bc'), false)
  assert.strictEqual(core.isInside('/a/b', '/a'), false)
  assert.strictEqual(core.isInside('/a/b', '/a/b/..x'), true)
  assert.strictEqual(core.isInside('', '/a'), false)
  assert.strictEqual(core.plain('$(bell) x'), '$ (bell) x')
})

let failed = 0
for (const [name, fn] of tests) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL ${name}\n     ${err.message}`)
  }
}
console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`)
process.exit(failed ? 1 : 0)
