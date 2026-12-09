'use strict'
// Unit tests for core.js. Run with: node test/core-unit.js
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const core = require('../core')

const tests = []
const test = (name, fn) => tests.push([name, fn])
const chr = (...codes) => String.fromCharCode(...codes) // characters that should not sit in this file as themselves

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
  assert.deepStrictEqual(ps.map((p) => p.paneId), ['block:1', 'block:2', 'block:3'])
  assert.deepStrictEqual(ps.map(core.paneNumber), ['1', '2.1', '2.2'])
  assert.strictEqual(ps[0].tabLabel, '') // the server's default label is not a name
  assert.strictEqual(ps[1].tabLabel, 'servers')
  assert.deepStrictEqual(ps.map((p) => p.focusedInTab), [true, false, true])
  assert.deepStrictEqual(ps.map((p) => p.inActiveTab), [false, true, true])
  assert.deepStrictEqual(core.panes(null), [])
  assert.deepStrictEqual(core.panes({ windows: [{ window_id: 'w', layers: null }] }), [])
  // who owns a pane and which machine it runs on come from the view
  const owned = { windows: [{ window_id: 'w', layers: [{ blocks: [{ ...block('block:9'), owner: 'client:me', host_id: 'host-1' }, block('block:10')] }] }] }
  assert.deepStrictEqual(core.panes(owned).map((p) => [p.owner, p.hostId]), [['client:me', 'host-1'], [null, '']])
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
  assert.strictEqual(core.paneName({ ...one, tabLabel: 'build' }, { program: 'make' }), 'build')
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

test('clientLabel: vscode:<folder>, with nothing a shell would trip over', () => {
  assert.strictEqual(core.clientLabel('demo'), 'vscode:demo')
  assert.strictEqual(core.clientLabel('my project'), 'vscode:my-project')
  assert.strictEqual(core.clientLabel('  a - b  '), 'vscode:a-b')
  assert.strictEqual(core.clientLabel('site (old) & co; $HOME `x` "q" \'r\''), 'vscode:site-old-co-HOME-x-q-r')
  assert.strictEqual(core.clientLabel('api.v2_next+1@work'), 'vscode:api.v2_next+1@work') // ordinary names stay as they are
  assert.strictEqual(core.clientLabel('tab\there' + chr(7) + chr(0x200b) + 'x'), 'vscode:tab-here-x')
  assert.strictEqual(core.clientLabel(''), 'vscode:window')
  assert.strictEqual(core.clientLabel(undefined), 'vscode:window')
  assert.strictEqual(core.clientLabel('***'), 'vscode:window')
  for (const name of ['demo', 'my project', 'x'.repeat(200), 'a b c d e f', chr(0xd83d, 0xde00).repeat(60)]) {
    const label = core.clientLabel(name)
    assert.ok(!/\s/.test(label), `no white space in ${JSON.stringify(label)}`)
    assert.ok(Array.from(label).length <= 48, 'at most 48 characters')
    assert.ok(!/[\ud800-\udbff]$/.test(label), 'never ends on half a character')
  }
})

test('paneEnv: the one Claude Code variable, by setting, and never outside a local folder', () => {
  const on = { CLAUDE_CODE_AUTO_CONNECT_IDE: 'true' }
  const table = [
    [{ mode: 'auto', claudeExtension: true, local: true }, on],
    [{ mode: 'auto', claudeExtension: false, local: true }, undefined],
    [{ mode: 'on', claudeExtension: false, local: true }, on],
    [{ mode: 'on', claudeExtension: true, local: true }, on],
    [{ mode: 'off', claudeExtension: true, local: true }, undefined],
    [{ mode: 'off', claudeExtension: false, local: true }, undefined],
    [{ mode: 'on', claudeExtension: true, local: false }, undefined], // a remote or virtual workspace
    [{ mode: 'auto', claudeExtension: true, local: false }, undefined],
    [{ mode: undefined, claudeExtension: true, local: true }, on], // no value, or one this version does not know, is the default: auto
    [{ mode: 'sometimes', claudeExtension: false, local: true }, undefined],
  ]
  for (const [input, want] of table) assert.deepStrictEqual(core.paneEnv(input), want, JSON.stringify(input))
})

test('paneEnv never passes on anything that names this window or makes the terminal pose as VS Code', () => {
  // Rex keeps a pane's environment for the pane's life; Codex and other tools behave worse under a false TERM_PROGRAM.
  for (const mode of ['auto', 'on', 'off', undefined]) {
    for (const claudeExtension of [true, false]) {
      for (const local of [true, false]) {
        const env = core.paneEnv({ mode, claudeExtension, local })
        if (env === undefined) continue
        assert.deepStrictEqual(Object.keys(env), ['CLAUDE_CODE_AUTO_CONNECT_IDE'])
        for (const name of Object.keys(env)) {
          assert.ok(!['TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TERM', 'FORCE_CODE_TERMINAL', 'CLAUDE_CODE_SSE_PORT', 'REX_CLIENT', 'BROWSER'].includes(name), name)
          assert.ok(!/^VSCODE_/.test(name), name)
        }
      }
    }
  }
})

test('CLIENT_ACTIONS: the one action rex open sends, with the schema the server checks arguments against', () => {
  assert.deepStrictEqual(core.CLIENT_ACTIONS.map((a) => a.name), ['client.url.open'])
  const [open] = core.CLIENT_ACTIONS
  assert.strictEqual(open.kind, 'client')
  assert.deepStrictEqual(open.args.required, ['url'])
  assert.strictEqual(open.args.properties.url.type, 'string')
  // client.keymap takes exactly these members of an action; any other would be refused
  for (const key of Object.keys(open)) assert.ok(['name', 'kind', 'title', 'description', 'category', 'keywords', 'args', 'repeats', 'source'].includes(key), key)
  assert.doesNotThrow(() => JSON.stringify(core.CLIENT_ACTIONS))
})

test('openTarget: web and mail links, local files, and everything else', () => {
  const table = [
    ['HTTPS://EXAMPLE.com/Upper', { kind: 'web', url: 'HTTPS://EXAMPLE.com/Upper' }], // the scheme is read ignoring case, the string is kept
    ['http://localhost:8080/cb?code=a%2Fb&state=x#f', { kind: 'web', url: 'http://localhost:8080/cb?code=a%2Fb&state=x#f' }],
    ['https://example.com/a\\b?next=C:\\x', { kind: 'web', url: 'https://example.com/a\\b?next=C:\\x' }], // a "\" after the host is the link's own business
    ['mailto:a@b?subject=x', { kind: 'mail', url: 'mailto:a@b?subject=x' }],
    ['file:///a/with%20space%20&%20odd%23name%3F.md', { kind: 'file', path: '/a/with space & odd#name?.md' }],
    ['file://localhost/a', { kind: 'file', path: '/a' }],
    ['FILE://LOCALHOST/a', { kind: 'file', path: '/a' }],
    ['file:/a/b', { kind: 'file', path: '/a/b' }],
    ['file:///a/b.html#part', { kind: 'file', path: '/a/b.html' }],
    ['file:///a/%E6%97%A5%E6%9C%AC.txt', { kind: 'file', path: '/a/' + chr(0x65e5, 0x672c) + '.txt' }],
    ['ssh://h', { kind: 'other', scheme: 'ssh' }],
    ['vscode://file/x', { kind: 'other', scheme: 'vscode' }],
    ['VSCode-Insiders://x', { kind: 'other', scheme: 'vscode-insiders' }],
    ['javascript:alert(1)', { kind: 'other', scheme: 'javascript' }],
    ['tel:+123', { kind: 'other', scheme: 'tel' }],
  ]
  for (const [url, want] of table) assert.deepStrictEqual(core.openTarget(url), want, url)
  const invalid = ['file://otherhost/a', 'file:///a%00b', 'file:///a%0Ab', 'file:relative', 'file://', 'file:///a%2Fb', 'file:///a%ZZ', 'example.com', '/just/a/path', '', '   ', 'https://', 'http:nohost', 'https:///path', 'https://exa mple.com/' + chr(10), 'x'.repeat(40000), undefined, null, 5, {}]
  for (const url of invalid) {
    const t = core.openTarget(url)
    assert.strictEqual(t.kind, 'invalid', `${JSON.stringify(url)} -> ${JSON.stringify(t)}`)
    assert.ok(t.why && !/[\u0000-\u001f]/.test(t.why), 'with a reason that is safe to print')
  }
  assert.ok(/another computer \(otherhost\)/.test(core.openTarget('file://otherhost/a').why))
  // The reason goes into the log: a user name and password in a file link stay out of it.
  const nas = core.openTarget('file://user:hunter2@nas.local/share/x')
  assert.strictEqual(nas.kind, 'invalid')
  assert.ok(/another computer/.test(nas.why) && !/hunter2|user|@/.test(nas.why), nas.why)
  assert.ok(!/share|secret/.test(core.openTarget('file://nas.local\\share\\secret/x').why))
  // A web link with a "\" where the host is named: a browser and other programs read different hosts from it. Refused.
  for (const url of ['https://evil.example\\@github.com/login', 'https://evil.example\\.github.com/', 'https://example.com\\reset\\TOKEN?x=1', 'http://a\\b']) {
    const t = core.openTarget(url)
    assert.strictEqual(t.kind, 'invalid', url)
    assert.ok(/host/.test(t.why) && !/TOKEN|github|evil/.test(t.why), t.why)
  }
  assert.ok(core.openTarget('a'.repeat(200) + '://x').scheme.length <= 32, 'a scheme is cut before it goes into a message')
})

test('performVerdict: only a program of the same user on this computer, and only with the setting on', () => {
  const setting = 'rexTabs.remoteControl'
  const me = { kind: 'peer', transport: 'unix', display: 'uid 501', uid: 501, gid: 20, pid: 7 }
  assert.strictEqual(core.performVerdict({ enabled: true, principal: me, uid: 501, setting }), null)
  const refused = [
    [{ ...me, uid: 502 }, 501],
    [{ ...me, uid: 0 }, 501],
    [{ kind: 'paired_device', display: 'a phone' }, 501],
    [{ kind: 'tailscale', login_name: 'a@example.com' }, 501],
    [{ kind: 'anonymous' }, 501],
    [{ kind: 'windows_peer', sid: 'S-1' }, 501],
    [{ kind: 'peer' }, 501], // no uid given
    [me, undefined], // VS Code's own uid is not known (Windows)
    [{ kind: 'peer', uid: undefined }, undefined],
    [undefined, 501],
    [null, 501],
  ]
  for (const [principal, uid] of refused) {
    const v = core.performVerdict({ enabled: true, principal, uid, setting })
    assert.ok(v && v.code === 'refused' && v.message && v.offer === false, JSON.stringify(principal))
    assert.ok(!v.message.includes(setting), 'the setting is not what stands in the way')
  }
  // The setting off: refused whoever asks, with a sentence that names the setting.
  const off = core.performVerdict({ enabled: false, principal: me, uid: 501, setting })
  assert.strictEqual(off.code, 'refused')
  assert.strictEqual(off.message, "Rex Tabs in VS Code is not accepting actions. Turn on Remote Control in VS Code's settings (rexTabs.remoteControl).")
  assert.strictEqual(off.offer, true, 'worth telling the person: the setting is all that is missing')
  const offStranger = core.performVerdict({ enabled: false, principal: { kind: 'paired_device' }, uid: 501, setting })
  assert.ok(offStranger.code === 'refused' && offStranger.message === off.message && offStranger.offer === false, 'a device that would be refused anyway does not make VS Code offer the setting')
})

test('fileVerdict: a file is opened only for a requester on this computer, from a pane on this computer', () => {
  const unix = { kind: 'peer', transport: 'unix', uid: 501 }
  assert.strictEqual(core.fileVerdict({ principal: unix, paneHostId: 'h1', serverHostId: 'h1' }), null)
  assert.strictEqual(core.fileVerdict({ principal: unix, paneHostId: undefined, serverHostId: 'h1' }), null) // the pane is not one this window knows
  assert.strictEqual(core.fileVerdict({ principal: unix, paneHostId: 'h2', serverHostId: null }), null) // the server gave no host: nothing to compare
  const far = core.fileVerdict({ principal: unix, paneHostId: 'h2', serverHostId: 'h1' })
  assert.ok(far.code === 'refused' && /^That file is on another computer/.test(far.message))
  for (const principal of [{ kind: 'peer', transport: 'tcp', uid: 501 }, { kind: 'peer', uid: 501 }, undefined]) {
    assert.strictEqual(core.fileVerdict({ principal, paneHostId: 'h1', serverHostId: 'h1' }).code, 'refused')
  }
})

test('rateLimiter: so many in any stretch of time, then no more until it has passed', () => {
  const allow = core.rateLimiter(10, 10000)
  const first = Array.from({ length: 12 }, (_, i) => allow(1000 + i))
  assert.deepStrictEqual(first, [true, true, true, true, true, true, true, true, true, true, false, false])
  assert.strictEqual(allow(10999), false)
  assert.strictEqual(allow(11000), true) // the first one is ten seconds old
  assert.strictEqual(allow(11000), false)
  assert.strictEqual(allow(30000), true)
})

test('inFlight: so many at a time, and one more only when one has finished', () => {
  const links = core.inFlight(3)
  assert.deepStrictEqual([links.begin(), links.begin(), links.begin(), links.begin()], [true, true, true, false])
  assert.strictEqual(links.count, 3, 'one that was turned away is not counted')
  links.end()
  assert.strictEqual(links.begin(), true)
  assert.strictEqual(links.begin(), false)
  for (let i = 0; i < 10; i++) links.end() // more ends than begins leave nothing owed
  assert.strictEqual(links.count, 0)
  assert.deepStrictEqual([links.begin(), links.begin(), links.begin(), links.begin()], [true, true, true, false])
})

test('urlForLog and requesterForLog: enough to recognise a request, nothing that could hold a secret', () => {
  assert.strictEqual(core.urlForLog('https://user:pw@Example.com:8443/cb?code=secret#frag'), 'https://Example.com:8443')
  assert.strictEqual(core.urlForLog('HTTP://localhost:3000/x'), 'http://localhost:3000')
  assert.strictEqual(core.urlForLog('mailto:someone@example.com?subject=x'), 'mailto:')
  assert.strictEqual(core.urlForLog('file:///Users/a/secret-plan.txt'), 'file:')
  assert.strictEqual(core.urlForLog('file://otherhost/x'), 'file://otherhost')
  assert.strictEqual(core.urlForLog('file://user:hunter2@nas.local/share/x'), 'file://nas.local')
  // A browser reads "\" as the "/" that ends the host: the log names the host a browser would go to, and never what follows.
  assert.strictEqual(core.urlForLog('https://evil.example\\@github.com/login'), 'https://evil.example')
  assert.strictEqual(core.urlForLog('https://example.com\\reset\\TOKEN?x=1'), 'https://example.com')
  assert.strictEqual(core.urlForLog('file://nas.local\\share\\secret'), 'file://nas.local')
  assert.strictEqual(core.urlForLog('no scheme here'), '(not a URL)')
  assert.strictEqual(core.urlForLog(undefined), '(not a URL)')
  assert.ok(!/[\n\u001b]/.test(core.urlForLog('https://a' + chr(10) + 'b' + chr(27) + '[31m/x')))
  for (const url of ['https://example.com/cb?code=abc', 'https://example.com/a/b/c', 'vscode://x/y?token=abc']) assert.ok(!/abc|\/a\/b|token|[?#]|\/cb|\/y/.test(core.urlForLog(url)), url)
  assert.strictEqual(core.requesterForLog({ client_id: 'c', info: { name: 'rex', label: 'I am Rex.app' }, principal: { kind: 'peer', display: 'uid 501', uid: 501, pid: 1050 } }), 'uid 501, pid 1050')
  assert.strictEqual(core.requesterForLog({ principal: { kind: 'paired_device' } }), 'paired_device')
  assert.strictEqual(core.requesterForLog(undefined), 'an unidentified client')
  assert.ok(!core.requesterForLog({ principal: { display: 'a' + chr(10) + 'b' } }).includes(chr(10)))
})

test('eventAction: the whole table of pane events, for owner and viewer, with and without a stream', () => {
  // [event, owned and no stream, owned with a stream, not owned and no stream, not owned with a stream]
  const table = [
    ['process_changed', 'info', 'info', 'info', 'info'],
    ['program_status_changed', 'info', 'info', 'info', 'info'],
    ['program_status_removed', 'info', 'info', 'info', 'info'],
    ['title_changed', 'info', 'info', 'info', 'info'],
    ['bell', 'bell', 'bell', 'bell', 'bell'], // a mark only, so every window that lists the pane shows it
    ['progress_report', 'progress', 'progress', 'progress', 'progress'],
    ['desktop_notification', 'notify', 'notify', 'ignore', 'ignore'], // shown once: by the owner
    ['clipboard_written', 'clipboard', 'ignore', 'ignore', 'ignore'], // VS Code's emulator copies what it reads from a stream
    ['url_clicked', 'ignore', 'ignore', 'ignore', 'ignore'], // another client's mouse
    ['selection_copied', 'ignore', 'ignore', 'ignore', 'ignore'],
    ['child_exited', 'ignore', 'ignore', 'ignore', 'ignore'], // acted on once, from the stream
    ['size_changed', 'ignore', 'ignore', 'ignore', 'ignore'],
    ['pwd_changed', 'ignore', 'ignore', 'ignore', 'ignore'],
    ['ports_changed', 'ignore', 'ignore', 'ignore', 'ignore'],
    ['program_resume_changed', 'ignore', 'ignore', 'ignore', 'ignore'],
    ['something_new_in_rex_2', 'ignore', 'ignore', 'ignore', 'ignore'],
    [undefined, 'ignore', 'ignore', 'ignore', 'ignore'],
  ]
  const cases = [
    { owned: true, stream: false },
    { owned: true, stream: true },
    { owned: false, stream: false },
    { owned: false, stream: true },
  ]
  for (const [name, ...want] of table) {
    cases.forEach((c, i) => assert.strictEqual(core.eventAction(name, c), want[i], `${name} ${JSON.stringify(c)}`))
  }
  assert.strictEqual(core.eventAction('bell'), 'bell')
  // A pane another client owns is in use there: its bell is that client's to show, and every other event is treated as for any pane this window does not own.
  for (const stream of [false, true]) {
    assert.strictEqual(core.eventAction('bell', { owned: false, stream, elsewhere: true }), 'ignore')
    assert.strictEqual(core.eventAction('bell', { owned: false, stream, elsewhere: false }), 'bell', 'a pane nobody owns is marked')
    for (const [name, , , notOwned, notOwnedStream] of table) {
      if (name !== 'bell') assert.strictEqual(core.eventAction(name, { owned: false, stream, elsewhere: true }), stream ? notOwnedStream : notOwned, String(name))
    }
  }
  assert.strictEqual(core.eventAction('desktop_notification'), 'ignore', 'who owns it is not known: not shown')
  // Nothing with an effect outside the status bar is ever done by a window that does not own the pane.
  for (const [name] of table) assert.ok(['info', 'bell', 'progress', 'ignore'].includes(core.eventAction(name, { owned: false, stream: false })), String(name))
})

test('progressOf and paneBadge: what a status bar entry shows', () => {
  assert.deepStrictEqual(core.progressOf({ state: 'set', progress: 42 }), { state: 'set', progress: 42 })
  assert.deepStrictEqual(core.progressOf({ state: 'set', progress: 255 }), { state: 'set', progress: 100 }) // the schema allows up to 255
  assert.deepStrictEqual(core.progressOf({ state: 'set', progress: -3 }), { state: 'set', progress: 0 })
  assert.deepStrictEqual(core.progressOf({ state: 'set' }), { state: 'indeterminate', progress: null })
  assert.deepStrictEqual(core.progressOf({ state: 'set', progress: null }), { state: 'indeterminate', progress: null })
  assert.deepStrictEqual(core.progressOf({ state: 'indeterminate' }), { state: 'indeterminate', progress: null })
  assert.deepStrictEqual(core.progressOf({ state: 'pause', progress: 30 }), { state: 'pause', progress: 30 })
  assert.deepStrictEqual(core.progressOf({ state: 'error' }), { state: 'error', progress: null })
  assert.strictEqual(core.progressOf({ state: 'remove' }), null)
  assert.strictEqual(core.progressOf({ state: 'later-addition', progress: 5 }), null)
  assert.strictEqual(core.progressOf(undefined), null)

  const badge = (info) => {
    const b = core.paneBadge(info)
    return [b.prefix, b.suffix, b.notes.join('; ')]
  }
  assert.deepStrictEqual(badge({}), ['', '', ''])
  assert.deepStrictEqual(badge(undefined), ['', '', ''])
  assert.deepStrictEqual(badge({ state: 'idle' }), ['', '', ''])
  assert.deepStrictEqual(badge({ state: 'working' }), ['$(sync~spin) ', '', '']) // as before this version
  assert.deepStrictEqual(badge({ state: 'blocked' }), ['$(bell-dot) ', '', ''])
  assert.deepStrictEqual(badge({ state: 'done' }), ['$(check) ', '', ''])
  assert.deepStrictEqual(badge({ state: 'error' }), ['$(error) ', '', ''])
  assert.deepStrictEqual(badge({ bell: true }), ['$(bell) ', '', 'rang the bell'])
  assert.deepStrictEqual(badge({ progress: { state: 'set', progress: 42 } }), ['', ' 42%', '42%'])
  assert.deepStrictEqual(badge({ progress: { state: 'indeterminate', progress: null } }), ['', ' $(loading~spin)', 'busy'])
  assert.deepStrictEqual(badge({ progress: { state: 'error', progress: null } }), ['', ' $(error)', 'failed'])
  assert.deepStrictEqual(badge({ progress: { state: 'error', progress: 7 } }), ['', ' $(error) 7%', 'failed at 7%'])
  assert.deepStrictEqual(badge({ progress: { state: 'pause', progress: null } }), ['', ' $(debug-pause)', 'paused'])
  assert.deepStrictEqual(badge({ progress: { state: 'pause', progress: 30 } }), ['', ' $(debug-pause) 30%', 'paused at 30%'])
  // combined with what the program reports about itself: the bell comes first, and no picture is drawn twice
  assert.deepStrictEqual(badge({ state: 'working', bell: true, progress: { state: 'set', progress: 42 } }), ['$(bell) $(sync~spin) ', ' 42%', 'rang the bell; 42%'])
  assert.deepStrictEqual(badge({ state: 'done', bell: true }), ['$(bell) $(check) ', '', 'rang the bell'])
  assert.deepStrictEqual(badge({ state: 'blocked', bell: true }), ['$(bell-dot) ', '', 'rang the bell'])
  assert.deepStrictEqual(badge({ state: 'working', progress: { state: 'indeterminate', progress: null } }), ['$(sync~spin) ', '', 'busy'])
  assert.deepStrictEqual(badge({ state: 'error', progress: { state: 'error', progress: 7 } }), ['$(error) ', ' 7%', 'failed at 7%'])
  assert.ok(core.paneBadge({ bell: true }).prefix.startsWith('$(bell)'))
})

test('notificationText: what a program sent, made harmless', () => {
  assert.strictEqual(core.notificationText('claude', '', 'Done'), 'claude: Done') // OSC 9 has no title
  assert.strictEqual(core.notificationText('claude', 'Claude Code', 'Needs your answer'), 'claude: Claude Code: Needs your answer')
  assert.strictEqual(core.notificationText('zsh', 'only a title', ''), 'zsh: only a title')
  assert.strictEqual(core.notificationText('zsh', '', ''), '', 'no words: nothing to show')
  assert.strictEqual(core.notificationText('zsh', ' \n ', '\t'), '')
  assert.strictEqual(core.notificationText('', '', 'x'), 'Rex: x')
  assert.strictEqual(core.notificationText(undefined, undefined, undefined), '')
  // newlines, escape sequences and other control characters become single spaces
  assert.strictEqual(core.notificationText('zsh', 'a\nb', 'c\r\n\td' + chr(27) + '[31m e' + chr(0) + chr(7) + chr(0x9b) + 'f'), 'zsh: a b: c d [31m e f')
  // the characters that hide or reorder text
  assert.strictEqual(core.notificationText('zsh', '', 'pay' + chr(0x202e) + 'dlo' + chr(0x200b) + chr(0x2028) + 'x' + chr(0xfeff)), 'zsh: pay dlo x')
  // VS Code would make [label](command:…) a link that runs the command: no "](" may survive
  const link = core.notificationText('zsh', '[x](command:workbench.action.terminal.kill)', '[y](https://example.invalid) [z](file:///etc/passwd)')
  assert.ok(!link.includes(']('), link)
  assert.strictEqual(link, 'zsh: [x] (command:workbench.action.terminal.kill): [y] (https://example.invalid) [z] (file:///etc/passwd)')
  for (const sly of ['[x]' + chr(0) + '(command:a)', '[x]' + chr(0x200b) + '(command:a)', '[x]\n(command:a)', '[x]](command:a)', '[x](' + chr(27) + 'command:a)']) {
    assert.ok(!core.notificationText('zsh', sly, sly).includes(']('), JSON.stringify(sly))
  }
  assert.ok(!core.notificationText('a]', '(command:b)', '').includes(']('), 'not across the parts either')
  assert.ok(!core.notificationText('[n]', '', '(command:b)').includes(']('))
  assert.strictEqual(core.notificationText('zsh', '', '$(bell) $(sync~spin)'), 'zsh: $ (bell) $ (sync~spin)') // no icons either
  // cut to 300 characters, never in the middle of one
  const long = core.notificationText('zsh', 'T', 'word '.repeat(400))
  assert.strictEqual(Array.from(long).length <= 300, true, String(Array.from(long).length))
  assert.ok(long.endsWith(chr(0x2026)), 'a cut line says so')
  assert.strictEqual(core.notificationText('zsh', '', 'x'.repeat(2000)).length, 300)
  const faces = core.notificationText('zsh', '', chr(0xd83d, 0xde00).repeat(500))
  assert.strictEqual(Array.from(faces).length, 300)
  assert.ok(!/[\ud800-\udbff]$/.test(faces.slice(0, -1)), 'no half character before the ellipsis')
  assert.ok(!core.notificationText('zsh', '', ('[a]'.repeat(99) + '](x)').repeat(3)).includes(']('))
})

test('notifyGate: one per pane every two seconds, and no line twice from one pane within five', () => {
  const allow = core.notifyGate()
  assert.strictEqual(allow('b1', 'one', 0), true)
  assert.strictEqual(allow('b1', 'two', 100), false, 'the same pane, too soon')
  assert.strictEqual(allow('b2', 'three', 100), true, 'another pane')
  assert.strictEqual(allow('b3', 'one', 200), true, 'the same line from another pane is that pane\'s own request')
  assert.strictEqual(allow('b1', 'one', 2100), false, 'the same line again within five seconds')
  assert.strictEqual(allow('b1', 'four', 2100), true)
  assert.strictEqual(allow('b1', 'one', 5000), true)
  // Two panes that run the same program are named alike and say the same words: each is shown, and each only once.
  const two = core.notifyGate()
  const line = 'claude: Claude is waiting for your input'
  assert.deepStrictEqual([two('a', line, 0), two('b', line, 3000), two('a', line, 3500), two('b', line, 6000), two('a', line, 6000)], [true, true, false, false, true])
  // A pane's ID and a line are kept apart: one pair is never taken for another.
  const apart = core.notifyGate({ perPaneMs: 0 })
  assert.deepStrictEqual([apart('a', 'b: x', 0), apart('a: b', 'x', 0), apart('a', 'b: x', 1)], [true, true, false])
  const burst = core.notifyGate()
  assert.strictEqual(Array.from({ length: 20 }, (_, i) => burst('b', `message ${i}`, 1000 + i)).filter(Boolean).length, 1)
  const custom = core.notifyGate({ perPaneMs: 10, sameTextMs: 20 })
  assert.deepStrictEqual([custom('b', 'x', 0), custom('b', 'y', 9), custom('b', 'y', 10), custom('b', 'x', 19), custom('b', 'x', 21)], [true, false, true, false, true])
})

test('package.json and README.md agree on the settings, their defaults and the version', () => {
  const root = path.join(__dirname, '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
  const props = manifest.contributes.configuration.properties
  const section = /^## Settings$([\s\S]*?)^## /m.exec(readme)
  assert.ok(section, 'the README has a Settings section')
  const rows = new Map()
  for (const line of section[1].split('\n')) {
    const m = /^\| `(rexTabs\.[\w.]+)` \| ([^|]*) \|/.exec(line)
    if (m) rows.set(m[1], m[2].trim())
  }
  assert.deepStrictEqual(Array.from(rows.keys()).sort(), Object.keys(props).sort(), 'every setting is in the README\'s table, and the table lists nothing else')
  for (const [name, prop] of Object.entries(props)) {
    const want = prop.default === '' ? 'empty' : '`' + String(prop.default) + '`'
    assert.strictEqual(rows.get(name), want, `the default of ${name}`)
    assert.ok(/^rexTabs\./.test(name) && (prop.markdownDescription || prop.description), `${name} is described`)
  }
  // The settings that decide what other programs may do can be set in user settings only.
  for (const name of ['rexTabs.remoteControl', 'rexTabs.notifications', 'rexTabs.claudeCode.autoConnect', 'rexTabs.serverSocket']) {
    assert.strictEqual(props[name].scope, 'application', name)
    assert.ok(/user settings only/i.test(props[name].markdownDescription), `${name} says so`)
    assert.ok(/User settings only/.test(section[1].split('\n').find((l) => l.includes('`' + name + '`'))), `the README says so for ${name}`)
  }
  assert.strictEqual(props['rexTabs.remoteControl'].default, false)
  assert.strictEqual(props['rexTabs.notifications'].default, true)
  assert.strictEqual(props['rexTabs.claudeCode.autoConnect'].default, 'auto')
  assert.deepStrictEqual(props['rexTabs.claudeCode.autoConnect'].enum, ['auto', 'on', 'off'])
  assert.ok(readme.includes('`v' + manifest.version + '`'), `the README names the tag v${manifest.version}`)
})

test('stepTab, stepPane and tabPane: tabs go round by tab, panes inside their tab, and a tab shows the pane shown last', () => {
  const list = core.panes(VIEW) // tab 1 with one pane, tab 2 with two, of which Rex has the second focused
  const ids = (p) => (p ? p.paneId : null)
  assert.deepStrictEqual(list.map((p) => core.paneNumber(p)), ['1', '2.1', '2.2'])
  const three = list.concat([{ ...list[0], paneId: 'block:9', tabId: 'window:c', tab: 3 }])
  // By tab: the pane Rex has focused in a tab, unless this window showed another one of it last.
  assert.strictEqual(ids(core.stepTab(three, 'block:1', 1)), 'block:3')
  assert.strictEqual(ids(core.stepTab(three, 'block:2', 1)), 'block:9', 'from either pane of tab 2 the next tab is tab 3')
  assert.strictEqual(ids(core.stepTab(three, 'block:3', 1)), 'block:9')
  assert.strictEqual(ids(core.stepTab(three, 'block:9', 1)), 'block:1', 'round at the end')
  assert.strictEqual(ids(core.stepTab(three, 'block:1', -1)), 'block:9', 'and at the start')
  assert.strictEqual(ids(core.stepTab(three, 'block:9', -1)), 'block:3', 'a step back is not a step forward')
  assert.strictEqual(ids(core.stepTab(three, 'block:1', 2)), 'block:9')
  assert.strictEqual(ids(core.stepTab(three, null, 1)), 'block:1', 'from nowhere, forward starts at the first tab')
  assert.strictEqual(ids(core.stepTab(three, 'block:gone', -1)), 'block:9', 'and back at the last')
  const last = new Map([['window:b', 'block:2']])
  assert.strictEqual(ids(core.stepTab(three, 'block:1', 1, last)), 'block:2', 'the pane this window showed last in the tab')
  assert.strictEqual(ids(core.stepTab(three, 'block:1', 1, new Map([['window:b', 'block:gone']]))), 'block:3', 'unless it is gone')
  assert.strictEqual(ids(core.stepTab(list.slice(0, 1), 'block:1', 1)), 'block:1', 'a single tab is its own neighbour')
  assert.strictEqual(core.stepTab([], 'block:1', 1), null)
  assert.strictEqual(core.stepTab(undefined, null, -1), null)
  // By pane: inside the tab only.
  assert.strictEqual(ids(core.stepPane(three, 'block:2', 1)), 'block:3')
  assert.strictEqual(ids(core.stepPane(three, 'block:3', 1)), 'block:2', 'round inside the tab, never on to the next one')
  assert.strictEqual(ids(core.stepPane(three, 'block:2', -1)), 'block:3')
  assert.strictEqual(ids(core.stepPane(three, 'block:1', 1)), 'block:1', 'a tab of one pane has nowhere to go')
  assert.strictEqual(core.stepPane(three, 'block:gone', 1), null, 'no pane, no tab to stay in')
  assert.strictEqual(core.stepPane(three, null, 1), null)
  assert.strictEqual(core.stepPane(undefined, 'block:1', 1), null)
  // By number.
  assert.strictEqual(ids(core.tabPane(three, 1)), 'block:1')
  assert.strictEqual(ids(core.tabPane(three, 2)), 'block:3', 'the pane Rex has focused in a split tab')
  assert.strictEqual(ids(core.tabPane(three, 2, last)), 'block:2', 'or the one shown here last')
  assert.strictEqual(ids(core.tabPane(three, -1)), 'block:9', '-1 is the last tab')
  assert.strictEqual(core.tabPane(three, 4), null)
  assert.strictEqual(core.tabPane(three, 0), null)
  assert.strictEqual(core.tabPane([], -1), null)
  const unfocused = list.map((p) => ({ ...p, focusedInTab: false }))
  assert.strictEqual(ids(core.tabPane(unfocused, 2)), 'block:2', 'else the first pane of the tab')
})

test('ownAction: Rex\'s own action names, each with what this window does for it, and no others', () => {
  assert.deepStrictEqual(core.ownAction('client.tab.new'), { does: 'newTab' })
  assert.deepStrictEqual(core.ownAction('client.tab.next'), { does: 'nextTab' })
  assert.deepStrictEqual(core.ownAction('client.tab.previous', {}), { does: 'previousTab' })
  assert.deepStrictEqual(core.ownAction('pane.focus_next'), { does: 'nextPane' })
  assert.deepStrictEqual(core.ownAction('pane.focus_previous'), { does: 'previousPane' })
  assert.deepStrictEqual(core.ownAction('pane.close'), { does: 'closePane' })
  assert.deepStrictEqual(core.ownAction('pane.go_to'), { does: 'goTo' })
  assert.deepStrictEqual(core.ownAction('pane.go_to', 'block:7'), { does: 'goTo', paneId: 'block:7' }, 'the status bar passes the pane')
  assert.deepStrictEqual(core.ownAction('pane.go_to', { paneId: 'block:7' }), { does: 'goTo' }, 'anything else is the list')
  assert.deepStrictEqual(core.ownAction('client.tab.goto', { index: 3 }), { does: 'goToTab', number: 3 })
  assert.deepStrictEqual(core.ownAction('client.tab.goto', { index: -1 }), { does: 'goToTab', number: -1 })
  for (const none of [undefined, null, {}, { tab: 2 }]) assert.deepStrictEqual(core.ownAction('client.tab.goto', none), { does: 'goTo' }, `no tab named: the list (${JSON.stringify(none)})`)
  for (const bad of ['3', 3, true, [3], 'block:7']) assert.strictEqual(core.ownAction('client.tab.goto', bad), null, `a tab given as ${JSON.stringify(bad)} and not as {index}`)
  for (const bad of [{ index: 0 }, { index: -2 }, { index: 1.5 }, { index: '2' }, { index: null }]) assert.strictEqual(core.ownAction('client.tab.goto', bad), null, JSON.stringify(bad))
  for (const d of ['right', 'down', 'left', 'up']) {
    assert.deepStrictEqual(core.ownAction('pane.split', { direction: d }), { does: 'split', direction: d })
    assert.deepStrictEqual(core.ownAction(`pane.split.${d}`), { does: 'split', direction: d })
  }
  assert.deepStrictEqual(core.ownAction('pane.split', { direction: 'auto' }), { does: 'split', direction: 'right' }, 'best fit is a split to the right here')
  assert.deepStrictEqual(core.ownAction('pane.split.auto'), { does: 'split', direction: 'right' })
  for (const bad of [undefined, {}, { direction: 'sideways' }, { direction: 1 }]) assert.strictEqual(core.ownAction('pane.split', bad), null, JSON.stringify(bad))
  // Everything else is the server's to answer: its own actions, the Rex app's other ones, and nonsense.
  for (const name of ['com.superlogical.terminal.clear', 'dev_layout', 'client.tab.close', 'client.find.open', 'pane.split.sideways', 'pane.splitright', 'pane.split.', 'PANE.CLOSE', '', 'constructor', '__proto__', 'toString']) {
    assert.strictEqual(core.ownAction(name, { direction: 'right', index: 1 }), null, name)
  }
  for (const bad of [undefined, null, 7, {}, ['pane.close']]) assert.strictEqual(core.ownAction(bad), null, String(bad))
  // The table of names is the one the lookup answers for, and every name in it is the Rex app's.
  const names = core.OWN_ACTIONS.map((a) => a.name)
  assert.strictEqual(new Set(names).size, names.length)
  for (const a of core.OWN_ACTIONS) {
    const args = a.name === 'client.tab.goto' ? { index: 1 } : a.name === 'pane.split' ? { direction: 'up' } : undefined
    assert.ok(core.ownAction(a.name, args), `${a.name} is performed`)
    assert.ok(/^(client\.tab|pane)\.[a-z_.]+$/.test(a.name) && a.title, `${a.name} has Rex's name and a title`)
  }
})

test('splitRequest: a direction as Rex\'s session.new_split wants it', () => {
  assert.deepStrictEqual(core.splitRequest('right'), { direction: 'horizontal', side: 'after' })
  assert.deepStrictEqual(core.splitRequest('left'), { direction: 'horizontal', side: 'before' })
  assert.deepStrictEqual(core.splitRequest('down'), { direction: 'vertical', side: 'after' })
  assert.deepStrictEqual(core.splitRequest('up'), { direction: 'vertical', side: 'before' })
})

test('pickableActions: the configuration file\'s actions and the titled ones of a block type', () => {
  const actions = [
    { name: 'com.superlogical.terminal.blob_read', kind: 'block', description: 'Read a blob.' },
    { name: 'com.superlogical.terminal.clear', kind: 'block', title: 'Clear Terminal' },
    { name: 'dev_layout', kind: 'lua', description: 'Three panes.', source: 'init.lua:12' },
    { name: 'titled', kind: 'lua', title: '  My Layout ' },
    { name: 'com.example.blank', kind: 'block', title: '   ' },
    { name: '', kind: 'lua' },
    { kind: 'lua', title: 'No name' },
    null,
    'text',
  ]
  assert.deepStrictEqual(core.pickableActions(actions), [
    { name: 'com.superlogical.terminal.clear', title: 'Clear Terminal', description: '', lua: false },
    { name: 'dev_layout', title: 'dev_layout', description: 'Three panes.', lua: true },
    { name: 'titled', title: 'My Layout', description: '', lua: true },
  ])
  for (const none of [undefined, null, {}, 'x', []]) assert.deepStrictEqual(core.pickableActions(none), [])
})

test('rootOf and rootNamed: the workspace folder a directory is in, and the one a key binding names', () => {
  const roots = [
    { name: 'api', path: '/w/api' },
    { name: 'web', path: '/w/web' },
    { name: 'pkg', path: '/w/api/pkg' },
    { name: 'Web', path: '/x/Web' },
  ]
  const name = (r) => (r ? r.name : null)
  assert.strictEqual(name(core.rootOf(roots, '/w/api')), 'api', 'the folder itself')
  assert.strictEqual(name(core.rootOf(roots, '/w/api/src/x')), 'api')
  assert.strictEqual(name(core.rootOf(roots, '/w/api/pkg/lib')), 'pkg', 'the innermost folder that holds it')
  assert.strictEqual(core.rootOf(roots, '/w/apix'), null, 'a name that only starts the same is another directory')
  assert.strictEqual(core.rootOf(roots, '/elsewhere'), null)
  assert.strictEqual(core.rootOf(roots, ''), null)
  assert.strictEqual(core.rootOf([], '/w/api'), null)
  assert.strictEqual(core.rootOf(undefined, '/w/api'), null)
  assert.strictEqual(name(core.rootNamed(roots, 'api')), 'api')
  assert.strictEqual(name(core.rootNamed(roots, 'API')), 'api', 'whatever the case, when that names one folder')
  assert.strictEqual(core.rootNamed(roots, 'web').path, '/w/web', 'the exact name first')
  assert.strictEqual(core.rootNamed(roots, 'WEB'), null, 'two folders differ only in case: neither')
  assert.strictEqual(name(core.rootNamed(roots, '/w/api/pkg')), 'pkg', 'by path')
  assert.strictEqual(name(core.rootNamed(roots, 1)), 'api', 'by place, counted from 1')
  assert.strictEqual(name(core.rootNamed(roots, 4)), 'Web')
  for (const none of [0, 5, -1, 1.5, '', 'nope', null, undefined, {}, true]) assert.strictEqual(core.rootNamed(roots, none), null, String(none))
})

test('versionAtLeast: VS Code\'s version against the one a feature needs', () => {
  assert.strictEqual(core.versionAtLeast('1.146.0', 1, 146), true)
  assert.strictEqual(core.versionAtLeast('1.150.2', 1, 146), true)
  assert.strictEqual(core.versionAtLeast('1.146.0-insider', 1, 146), true)
  assert.strictEqual(core.versionAtLeast('2.0.0', 1, 146), true)
  assert.strictEqual(core.versionAtLeast('1.145.9', 1, 146), false)
  assert.strictEqual(core.versionAtLeast('1.80.0', 1, 146), false)
  assert.strictEqual(core.versionAtLeast('0.999.0', 1, 146), false)
  for (const bad of ['', 'latest', null, undefined, 146]) assert.strictEqual(core.versionAtLeast(bad, 1, 146), false, String(bad))
})

test('plainMessage: words that are not the extension\'s own, made fit for a notification', () => {
  assert.strictEqual(core.plainMessage('init.lua:4: cannot deploy [retry](command:workbench.action.terminal.sendSequence?x)'), 'init.lua:4: cannot deploy [retry] (command:workbench.action.terminal.sendSequence?x)', 'no link')
  assert.strictEqual(core.plainMessage('a $(zap) b'), 'a $ (zap) b', 'no icon')
  assert.strictEqual(core.plainMessage(`one\ntwo${chr(0x1b)}[31m ${chr(0x200b)}three${chr(0x202e)}`), 'one two [31m three', 'no control or invisible characters')
  assert.strictEqual(core.plainMessage(`]${chr(0x200b)}(command:x)`), '] (command:x)', 'the two characters cannot be brought together by what is removed')
  assert.strictEqual(Array.from(core.plainMessage('x'.repeat(1000))).length, 300)
  assert.ok(core.plainMessage('x'.repeat(1000)).endsWith('…'))
  for (const [given, want] of [[null, ''], [undefined, ''], [7, '7'], ['  spaced  ', 'spaced']]) assert.strictEqual(core.plainMessage(given), want)
})

test('package.json, core.js, extension.js and README.md agree on the commands, which carry Rex\'s names, and no key is set', () => {
  const root = path.join(__dirname, '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const source = fs.readFileSync(path.join(root, 'extension.js'), 'utf8')
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
  const contributed = manifest.contributes.commands.map((c) => c.command)
  const titles = new Map(manifest.contributes.commands.map((c) => [c.command, c.title]))
  assert.strictEqual(new Set(contributed).size, contributed.length, 'no command is listed twice')
  for (const c of manifest.contributes.commands) assert.ok(c.title && c.category === 'Rex', `${c.command} has a title and the Rex category`)

  // Rex's own actions: the command is "rexTabs." and Rex's name, and the title is Rex's.
  const own = core.OWN_ACTIONS
  for (const a of own) assert.strictEqual(titles.get(`rexTabs.${a.name}`), a.title, `rexTabs.${a.name} is titled as Rex titles ${a.name}`)
  const needArgs = own.filter((a) => a.needsArgs).map((a) => `rexTabs.${a.name}`)
  assert.deepStrictEqual(needArgs, ['rexTabs.pane.split'], 'the one that does nothing without an argument')
  assert.strictEqual(titles.get('rexTabs.com.superlogical.terminal.clear'), 'Clear Terminal', 'the terminal\'s own action, under Rex\'s name and title')
  // "Go to Tab" for each of the first nine, which the Keyboard Shortcuts editor needs.
  const count = Number((/^const TAB_COMMANDS = (\d+)/m.exec(source) || [])[1])
  assert.strictEqual(count, 9)
  const numbered = Array.from({ length: count }, (_, i) => `rexTabs.client.tab.goto.${i + 1}`)
  numbered.forEach((id, i) => assert.strictEqual(titles.get(id), `Go to Tab ${i + 1}`))
  // The extension's own, which Rex has no action for.
  const extensionOnly = ['link', 'unlink', 'runAction', 'menu', 'reconnect', 'showLog'].map((n) => `rexTabs.${n}`)
  const expected = [...own.map((a) => `rexTabs.${a.name}`), ...numbered, 'rexTabs.com.superlogical.terminal.clear', ...extensionOnly]
  assert.deepStrictEqual(contributed.slice().sort(), expected.slice().sort(), 'package.json lists exactly these')
  // What activate() registers: the table, the nine, the terminal's clear, and those named one by one.
  assert.ok(/core\.OWN_ACTIONS\.map\(\(a\) => command\(a\.name,/.test(source), 'activate() registers Rex\'s actions from the table')
  assert.ok(/Array\.from\(\{ length: TAB_COMMANDS \}, \(_, i\) => command\(`client\.tab\.goto\.\$\{i \+ 1\}`/.test(source), 'and the nine numbered ones')
  assert.ok(/^const CLEAR_ACTION = 'com\.superlogical\.terminal\.clear'/m.test(source) && /command\(CLEAR_ACTION,/.test(source), 'and the terminal\'s clear')
  const byName = Array.from(source.matchAll(/^\s+command\('(\w+)',/gm), (m) => `rexTabs.${m[1]}`)
  assert.deepStrictEqual(byName.slice().sort(), extensionOnly.slice().sort(), 'and its own commands, nothing else')

  // No default keys: a person binds what they want.
  assert.strictEqual(manifest.contributes.keybindings, undefined, 'the extension sets no keys')
  // Left out of the Command Palette: the nine numbered commands, and the one that needs an argument.
  const hidden = manifest.contributes.menus.commandPalette
  assert.deepStrictEqual(hidden.map((h) => h.command).sort(), numbered.concat(needArgs).sort())
  for (const h of hidden) assert.strictEqual(h.when, 'false')
  // A key bound to any command is handled by VS Code while a terminal has the focus.
  const defaults = manifest.contributes.configurationDefaults
  assert.deepStrictEqual(Object.keys(defaults), ['terminal.integrated.commandsToSkipShell'], 'no other default of VS Code is changed')
  assert.deepStrictEqual(defaults['terminal.integrated.commandsToSkipShell'].slice().sort(), contributed.slice().sort(), 'every command, and nothing else')

  // The README names every command: by title in its table, by ID in the section on keys.
  const table = /^## Commands$([\s\S]*?)^## /m.exec(readme)
  const keys = /^## Keyboard shortcuts$([\s\S]*?)^## /m.exec(readme)
  assert.ok(table && keys, 'the README has a Commands and a Keyboard shortcuts section')
  for (const c of manifest.contributes.commands) {
    if (numbered.includes(c.command)) continue
    assert.ok(table[1].includes(`Rex: ${c.title}`), `the README's table has "Rex: ${c.title}"`)
    assert.ok(keys[1].includes('`' + c.command + '`'), `the README names ${c.command}`)
  }
  assert.ok(keys[1].includes('`rexTabs.client.tab.goto.1` to `rexTabs.client.tab.goto.9`'), 'and the nine numbered ones as a range')
  // The example bindings use commands and conditions that exist.
  for (const m of keys[1].matchAll(/"command": "(rexTabs\.[\w.]+)"/g)) assert.ok(contributed.includes(m[1]), `${m[1]} in the README's example`)
  const conditions = (/^const CONTEXT_KEYS = \[([^\]]*)\]/m.exec(source) || ['', ''])[1].split(',').map((x) => x.trim().replace(/'/g, ''))
  assert.deepStrictEqual(conditions, ['linked', 'tabActive'])
  for (const m of readme.matchAll(/"when": "([^"]*)"/g)) for (const w of m[1].matchAll(/\brexTabs\.(\w+)/g)) assert.ok(conditions.includes(w[1]), `rexTabs.${w[1]} in a "when" of the README is a condition the extension sets`)
})

test('historyLines: the scrollback VS Code keeps, or its default when the setting is not a count', () => {
  assert.strictEqual(core.historyLines(1000), 1000)
  assert.strictEqual(core.historyLines(0), 0, 'no scrollback is a valid answer')
  assert.strictEqual(core.historyLines(2500.9), 2500)
  assert.strictEqual(core.historyLines(100000), 100000)
  for (const bad of [-1, NaN, Infinity, '500', null, undefined, {}, true]) assert.strictEqual(core.historyLines(bad), 1000, String(bad))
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
