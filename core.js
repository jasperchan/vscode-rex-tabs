'use strict'
/**
 * Logic that needs neither VS Code nor a Rex server, so it can be unit-tested with plain Node:
 * where the server socket is, how a session view becomes a list of panes, how labels are chosen,
 * and every decision about what this window does for a program or for another Rex client.
 */
const path = require('path')

const TERMINAL_CREATOR = 'com.superlogical.terminal'
const SHELL_FLAVOR = 'com.superlogical.terminal.shell'
const DEFAULT_WINDOW_LABEL = /^Window [0-9a-f]{8}$/ // what the server calls a tab nobody named
const MAX_LABEL = 128
const MAX_CLIENT_LABEL = 48
const MAX_URL = 32768 // sign-in links run to a few thousand characters; nothing honest is longer than this
const MAX_NOTIFICATION = 300
// Control characters, and the invisible ones that reorder or hide text. None belongs in a line shown to a person.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g
const CONTROL = /[\u0000-\u001f\u007f]/

/** A server address as the rex CLI prints it (unix:///a%20b/server.sock) or a plain path -> a socket path, else null. */
function socketFromAddress(address, home) {
  if (typeof address !== 'string') return null
  let text = address.trim()
  if (!text) return null
  if (/^unix:\/\//i.test(text)) {
    try {
      text = decodeURIComponent(text.replace(/^unix:\/\//i, ''))
    } catch (_) {
      return null
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return null // tcp, ssh, pair...: only a local socket is supported
  }
  if (home && (text === '~' || text.startsWith('~/'))) text = path.join(home, text.slice(1))
  return path.isAbsolute(text) ? text : null
}

/**
 * Where a per-user Rex server listens, most likely first.
 * macOS: observed on Rex 1.0. Linux and FreeBSD: the directories are the documented ones
 * ("The socket is in $XDG_RUNTIME_DIR/rex ... FreeBSD ... ~/.local/state/rex/run"); the file
 * name server.sock is assumed from the macOS and shared-server paths and is not yet verified there.
 */
function socketCandidates({ platform, env, home, uid }) {
  const out = []
  const fromEnv = socketFromAddress(env.REX_SERVER, home)
  if (fromEnv) out.push(fromEnv)
  if (platform === 'darwin') {
    out.push(path.join(home, 'Library', 'Application Support', 'rex', 'server.sock'))
  } else if (platform === 'linux' || platform === 'freebsd') {
    if (env.REX_RUNTIME_DIR) out.push(path.join(env.REX_RUNTIME_DIR, 'server.sock'))
    if (env.XDG_RUNTIME_DIR) out.push(path.join(env.XDG_RUNTIME_DIR, 'rex', 'server.sock'))
    if (platform === 'linux' && Number.isInteger(uid)) out.push(path.join('/run/user', String(uid), 'rex', 'server.sock'))
    out.push(path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'rex', 'run', 'server.sock'))
  }
  return Array.from(new Set(out))
}

/**
 * Pick the socket to use. `setting` (a path or unix:// address) wins when given.
 * Returns {path, found, source}; path is null when this platform has no known default.
 */
function resolveSocket({ setting, platform, env, home, uid, exists }) {
  if (setting && String(setting).trim()) {
    const p = socketFromAddress(String(setting), home)
    return { path: p, found: !!p && exists(p), source: 'setting', invalid: !p }
  }
  const candidates = socketCandidates({ platform, env, home, uid })
  const hit = candidates.find((p) => exists(p))
  if (hit) return { path: hit, found: true, source: 'default' }
  return { path: candidates[0] || null, found: false, source: 'default' }
}

/** The terminal panes of a session view, in tab order. Tabs and panes are numbered from one. */
function panes(view) {
  const out = []
  const windows = (view && view.windows) || []
  windows.forEach((w, wi) => {
    const blocks = (w.layers || []).flatMap((l) => l.blocks || []).filter((b) => b && b.creator_name === TERMINAL_CREATOR)
    blocks.forEach((b, bi) => {
      out.push({
        paneId: b.block_id,
        tabId: w.window_id,
        tab: wi + 1,
        pane: bi + 1,
        paneCount: blocks.length,
        tabLabel: w.label && !DEFAULT_WINDOW_LABEL.test(w.label) ? w.label : '',
        paneLabel: b.label || '',
        owner: b.owner || null, // the client that owns the pane; null when nobody does
        hostId: b.host_id || '', // the machine the pane runs on; the server's own host_id for one that sees the server's files
        focusedInTab: b.block_id === w.focused_block_id,
        inActiveTab: w.window_id === view.active_window_id,
      })
    })
  })
  return out
}

/** "1" for a tab with one pane, "2.1" / "2.2" for a split tab. */
function paneNumber(p) {
  return p.paneCount > 1 ? `${p.tab}.${p.pane}` : String(p.tab)
}

/**
 * Which of a tab's panes to show when the tab is asked for: the one this window showed last
 * (`last` maps a tab's ID to that pane's ID, a Map or nothing), else the one Rex has focused in
 * the tab, else its first. Rex's own focus is the weaker hint: this window never moves it.
 */
function paneOfTab(inTab, last) {
  if (!inTab || !inTab.length) return null
  const lastId = last && typeof last.get === 'function' ? last.get(inTab[0].tabId) : undefined
  return inTab.find((p) => p.paneId === lastId) || inTab.find((p) => p.focusedInTab) || inTab[0]
}

/** The numbers of the tabs in `list`, in order. */
function tabNumbers(list) {
  return Array.from(new Set((list || []).map((p) => p.tab)))
}

/**
 * The pane to show for the tab `step` tabs after the tab of `fromPaneId` (before it for a negative
 * step), going round at either end. From a pane that is not in the list, or from none, a step
 * forward starts at the first tab and a step back at the last.
 */
function stepTab(list, fromPaneId, step, last) {
  const tabs = tabNumbers(list)
  if (!tabs.length) return null
  const from = list.find((p) => p.paneId === fromPaneId)
  const n = tabs.length
  const at = from ? (((tabs.indexOf(from.tab) + step) % n) + n) % n : step < 0 ? n - 1 : 0
  return paneOfTab(list.filter((p) => p.tab === tabs[at]), last)
}

/**
 * The pane `step` panes after `fromPaneId` within its own tab, going round at either end. null
 * when that pane is not in the list: there is then no tab to stay in.
 */
function stepPane(list, fromPaneId, step) {
  const from = (list || []).find((p) => p.paneId === fromPaneId)
  if (!from) return null
  const inTab = list.filter((p) => p.tab === from.tab)
  const n = inTab.length
  return inTab[(((inTab.indexOf(from) + step) % n) + n) % n]
}

/**
 * The pane to show for Rex tab `number`. Tabs count from 1, as in the status bar, and -1 is the
 * last tab, as in the Rex app's "Go to Tab". Which pane of a tab with several: see paneOfTab.
 */
function tabPane(list, number, last) {
  const all = list || []
  const tab = number === -1 ? Math.max(0, ...all.map((p) => p.tab)) : number
  return paneOfTab(all.filter((p) => p.tab === tab), last)
}

const SPLIT_DIRECTIONS = ['right', 'down', 'left', 'up']

/**
 * The Rex app's own actions that this window performs too, under the app's names and titles, so
 * that nothing is called one thing in Rex and another here. A key bound in init.lua with
 * `rex.bind("ctrl+b>c", "client.tab.new")` is bound in VS Code to the command
 * `rexTabs.client.tab.new`, and "Run Action" and what a configuration file action queues for the
 * client take the same names. Each is a VS Code command. `needsArgs` marks one that does nothing
 * without an argument, which only a key binding can give: it is left out of the Command Palette.
 */
const OWN_ACTIONS = [
  { name: 'client.tab.new', title: 'New Tab' },
  { name: 'client.tab.next', title: 'Show Next Tab' },
  { name: 'client.tab.previous', title: 'Show Previous Tab' },
  { name: 'client.tab.goto', title: 'Go to Tab' }, // {index}: counted from 1, -1 for the last; without one, the list
  { name: 'pane.go_to', title: 'Go to Anything…' },
  { name: 'pane.focus_next', title: 'Focus Next Pane' },
  { name: 'pane.focus_previous', title: 'Focus Previous Pane' },
  { name: 'pane.split', title: 'Split Pane', needsArgs: true }, // {direction}
  { name: 'pane.split.right', title: 'Split Pane Right' },
  { name: 'pane.split.down', title: 'Split Pane Down' },
  { name: 'pane.split.left', title: 'Split Pane Left' },
  { name: 'pane.split.up', title: 'Split Pane Up' },
  { name: 'pane.split.auto', title: 'Split Pane Best Fit' }, // a split to the right here: a VS Code window has no pane shape to fit
  { name: 'pane.close', title: 'Close Pane' },
]

/**
 * What this window does for one of those names:
 *   {does: 'newTab' | 'nextTab' | 'previousTab' | 'nextPane' | 'previousPane' | 'closePane'}
 *   {does: 'goTo', paneId?}       the list to pick from, or the pane itself when its ID is given
 *   {does: 'goToTab', number}     the Rex tab, counted from 1; -1 is the last
 *   {does: 'split', direction}    'right', 'down', 'left' or 'up'
 * and null for every other name, which is then an action of the server's or of nobody, and for
 * one of these with an argument it cannot use. "Go to Tab" without a tab opens the list to pick from.
 */
function ownAction(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  switch (name) {
    case 'client.tab.new':
      return { does: 'newTab' }
    case 'client.tab.next':
      return { does: 'nextTab' }
    case 'client.tab.previous':
      return { does: 'previousTab' }
    case 'client.tab.goto':
      if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) return null // "3" or 3 in place of {index: 3}
      if (a.index === undefined) return { does: 'goTo' }
      return Number.isInteger(a.index) && (a.index >= 1 || a.index === -1) ? { does: 'goToTab', number: a.index } : null
    case 'pane.go_to':
      return typeof args === 'string' && args ? { does: 'goTo', paneId: args } : { does: 'goTo' } // the status bar passes the pane's ID
    case 'pane.focus_next':
      return { does: 'nextPane' }
    case 'pane.focus_previous':
      return { does: 'previousPane' }
    case 'pane.close':
      return { does: 'closePane' }
    case 'pane.split':
      return splitAction(a.direction)
    default: {
      const m = /^pane\.split\.([a-z]+)$/.exec(String(name))
      return m ? splitAction(m[1]) : null
    }
  }
}

function splitAction(direction) {
  if (direction === 'auto') return { does: 'split', direction: 'right' }
  return SPLIT_DIRECTIONS.includes(direction) ? { does: 'split', direction } : null
}

/** How Rex is asked for a split in `direction`: side by side or one above the other, and on which side of the pane. */
function splitRequest(direction) {
  return {
    direction: direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical',
    side: direction === 'left' || direction === 'up' ? 'before' : 'after',
  }
}

/**
 * The server's actions a person would pick from a list: the configuration file's own (rex.action
 * in init.lua), and those of a block type that carry a title, such as Clear Terminal. The rest of
 * a block type's actions are calls for programs, with nothing a person could say to them.
 */
function pickableActions(actions) {
  const out = []
  for (const a of Array.isArray(actions) ? actions : []) {
    if (!a || typeof a.name !== 'string' || !a.name) continue
    const title = typeof a.title === 'string' ? a.title.trim() : ''
    if (a.kind !== 'lua' && !title) continue
    out.push({ name: a.name, title: title || a.name, description: typeof a.description === 'string' ? a.description : '', lua: a.kind === 'lua' })
  }
  return out
}

/**
 * The workspace folder a directory belongs to: the innermost of `roots` ([{name, path}]) that is
 * the directory or holds it. null when it is in none of them.
 */
function rootOf(roots, dir) {
  let best = null
  for (const r of roots || []) {
    if (!r || !r.path || !isInside(r.path, dir)) continue
    if (!best || r.path.length > best.path.length) best = r
  }
  return best
}

/**
 * The workspace folder a key binding's argument names: by the name VS Code shows for it, by its
 * path, or by its place among the folders, counted from 1. null when it names none, or more than one.
 */
function rootNamed(roots, want) {
  const all = roots || []
  if (Number.isInteger(want)) return all[want - 1] || null
  if (typeof want !== 'string' || !want) return null
  const byPath = all.filter((r) => r.path === want)
  if (byPath.length === 1) return byPath[0]
  const exact = all.filter((r) => r.name === want)
  if (exact.length === 1) return exact[0]
  const loose = all.filter((r) => String(r.name).toLowerCase() === want.toLowerCase())
  return loose.length === 1 ? loose[0] : null
}

/** Is VS Code's version, such as "1.150.0" or "1.151.0-insider", at least major.minor? */
function versionAtLeast(version, major, minor) {
  const m = /^(\d+)\.(\d+)/.exec(String(version || ''))
  return !!m && (Number(m[1]) > major || (Number(m[1]) === major && Number(m[2]) >= minor))
}

/**
 * Text that did not come from this extension (an error from the Rex server, which may quote a
 * configuration file action or a program), made fit for a VS Code notification as
 * notificationText does it: no control or invisible characters, no "$(" icon, no "](" that would
 * make a link, and no more than 300 characters.
 */
function plainMessage(text) {
  const line = plain(
    String(text == null ? '' : text)
      .replace(UNPRINTABLE, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ).replace(/\]\(/g, '] (')
  return Array.from(line).length > MAX_NOTIFICATION ? cut(line, MAX_NOTIFICATION - 1).trimEnd() + '…' : line
}

// Script names that say nothing about the program: the interpreter's own name is no worse.
const GENERIC_SCRIPT = /^(index|main|cli|app|bin|run|start|__main__)$/i

/**
 * The program in the foreground of a pane, from its `process` method: claude, zsh, vim...
 * A program that is a script (Codex installed with npm runs as `node .../bin/codex`) is named after
 * the script, which Rex reports for interpreters, not after node or python.
 */
function programName(proc) {
  const fg = proc && proc.foreground
  if (!fg || typeof fg !== 'object') return ''
  const name = path.basename(String(fg.argv0 || fg.name || '')).replace(/^-/, '')
  if (name === 'login') return '' // what a new pane runs for an instant before its shell starts
  if (typeof fg.script === 'string' && fg.script) {
    const script = path.basename(fg.script).replace(/\.(c|m)?(j|t)sx?$|\.py$|\.rb$|\.pl$|\.php$|\.sh$/i, '')
    if (script && !GENERIC_SCRIPT.test(script)) return script
  }
  return name
}

/** One word for what the programs in a pane say they are doing, from `program_status`. */
function programState(status) {
  const states = ((status && status.records) || []).map((r) => r && r.state)
  return ['blocked', 'error', 'working', 'done'].find((s) => states.includes(s)) || 'idle'
}

/**
 * What to call a pane, as tmux names a window: a name the user gave the tab wins, then the
 * foreground program, then a label the user gave the pane.
 */
function paneName(p, info) {
  if (p && p.tabLabel && p.paneCount === 1) return p.tabLabel
  if (info && info.program) return info.program
  if (p && p.paneLabel && p.paneLabel !== 'shell') return p.paneLabel
  if (p && p.tabLabel) return p.tabLabel
  return 'shell'
}

/** A label the server accepts: no control characters, trimmed, at most 128 characters, not shaped like a flag. */
function cleanLabel(text) {
  const s = String(text == null ? '' : text)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .replace(/^-+/, '')
    .slice(0, MAX_LABEL)
    .trim()
  return s
}

/** Fill ${workspaceFolderBasename} and ${parentFolderBasename} in a label template. */
function expandLabel(template, folderName, parentName) {
  const filled = String(template || '${workspaceFolderBasename}')
    .replace(/\$\{workspaceFolderBasename\}/g, folderName || '')
    .replace(/\$\{parentFolderBasename\}/g, parentName || '')
  return cleanLabel(filled) || cleanLabel(folderName) || 'workspace'
}

/** `wanted`, or the nearest label no session has yet (labels match ignoring case, as in Rex). */
function distinctLabel(wanted, taken, parentName) {
  const used = new Set((taken || []).map((l) => String(l).toLowerCase()))
  if (!used.has(wanted.toLowerCase())) return wanted
  const withParent = parentName ? cleanLabel(`${parentName}/${wanted}`) : ''
  if (withParent && !used.has(withParent.toLowerCase())) return withParent
  for (let n = 2; n < 1000; n++) {
    const numbered = cleanLabel(`${wanted.slice(0, MAX_LABEL - 5)} ${n}`)
    if (!used.has(numbered.toLowerCase())) return numbered
  }
  return wanted
}

/** Sessions whose label equals `label`, ignoring case. */
function sessionsLabeled(sessions, label) {
  const want = String(label).toLowerCase()
  return (sessions || []).filter((s) => s && typeof s.label === 'string' && s.label.toLowerCase() === want)
}

/** Is `child` the directory `dir` or somewhere below it? Both absolute. */
function isInside(dir, child) {
  if (!dir || !child) return false
  const rel = path.relative(dir, child)
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
}

/**
 * How many lines of scrollback to ask Rex for, from VS Code's `terminal.integrated.scrollback`: what the
 * emulator keeps beyond the screen. Anything that is not a count is taken as VS Code's default.
 */
function historyLines(setting) {
  const n = typeof setting === 'number' ? Math.floor(setting) : NaN
  return n >= 0 && Number.isFinite(n) ? n : 1000
}

/** Text safe to put in a status bar item, where "$(name)" would be drawn as an icon. */
function plain(text) {
  return String(text).replace(/\$\(/g, '$ (')
}

/** The first `max` characters of `text`, never half of one. */
function cut(text, max) {
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max).join('') : text
}

/**
 * What other Rex clients see this window called, and what a person types after `rex -C`:
 * "vscode:<folder>". The rex CLI prints a client's label unquoted in its hints (`Run "rex -C
 * <label> actions"`), so the label holds no space and nothing else a shell would read as syntax:
 * each run of such characters in the folder's name becomes one "-".
 */
function clientLabel(folderName) {
  const name = String(folderName == null ? '' : folderName)
    .replace(UNPRINTABLE, ' ')
    .replace(/[\s"'`$\\!&|;<>(){}[\]*?#~^]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '')
  return cut(`vscode:${name || 'window'}`, MAX_CLIENT_LABEL)
}

// --- what a pane made here starts with -----------------------------------------

/**
 * The environment variables a pane that Rex Tabs creates starts with, or undefined for none.
 * There is one, ever: CLAUDE_CODE_AUTO_CONNECT_IDE=true, Claude Code's documented switch for
 * connecting to the editor from a terminal it does not recognise as the editor's own. `mode` is the
 * setting: 'on', 'off', or 'auto', which sets it only where the Claude Code extension is installed.
 * Never outside a folder on this machine (`local`): the editor Claude would look for is not there.
 *
 * Nothing else may be added here. A pane keeps its environment for life and outlives the
 * window, so anything that names this window (a socket, a port, a token) would go stale in it, and
 * anything that makes the pane claim to be VS Code's own terminal would be untrue.
 */
function paneEnv({ mode, claudeExtension, local }) {
  if (!local) return undefined
  const wanted = mode === 'on' || (mode !== 'off' && !!claudeExtension) // an unknown value counts as the default, 'auto'
  return wanted ? { CLAUDE_CODE_AUTO_CONNECT_IDE: 'true' } : undefined
}

// --- requests from other Rex clients ("rex open") ---------------------------------

/**
 * The actions this window performs for other clients, as declared to the server with
 * client.keymap. The name and the argument schema are the ones the Rex app declares for the same
 * action, which is the one `rex open` sends.
 */
const CLIENT_ACTIONS = [
  {
    name: 'client.url.open',
    kind: 'client',
    title: 'Open URL',
    description: 'Opens a link in the browser, or a file on this computer in the editor.',
    args: {
      type: 'object',
      properties: { url: { type: 'string', description: 'The URL to open, with its scheme, such as https://example.com.' } },
      required: ['url'],
    },
  },
]

/**
 * What a URL sent with client.url.open asks for:
 *   {kind: 'web' | 'mail', url}  an http, https or mailto link; `url` is the string as it came, so
 *                                that the escapes in a sign-in link reach the browser untouched
 *   {kind: 'file', path}         a file: URL for this computer, as an absolute path
 *   {kind: 'other', scheme}      any other scheme: it would start whatever app claims it
 *   {kind: 'invalid', why}       not something to open; `why` completes "…cannot open that: "
 */
function openTarget(url) {
  if (typeof url !== 'string' || !url.trim()) return { kind: 'invalid', why: 'no URL was given' }
  if (url.length > MAX_URL) return { kind: 'invalid', why: `the URL is longer than ${MAX_URL} characters` }
  if (CONTROL.test(url)) return { kind: 'invalid', why: 'the URL holds control characters' }
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(url)
  if (!m) return { kind: 'invalid', why: 'it is not a URL with a scheme, such as https://example.com' }
  const scheme = m[1].toLowerCase()
  const rest = url.slice(m[0].length)
  if (scheme === 'http' || scheme === 'https') {
    if (!/^\/\/[^/?#\s]/.test(rest)) return { kind: 'invalid', why: 'the link names no host' }
    // A browser reads "\" in a web link as "/", so for it the host ends there; other programs take the
    // "\" for part of the host, or of a user name before an "@". No honest link has one in that place,
    // and for one that does the log could not say which host was opened.
    if (/^\/\/[^/?#]*\\/.test(rest)) return { kind: 'invalid', why: 'the link has a "\\" where its host is named' }
    return { kind: 'web', url }
  }
  if (scheme === 'mailto') return { kind: 'mail', url }
  if (scheme !== 'file') return { kind: 'other', scheme: cut(scheme, 32) }
  let at = rest
  if (rest.startsWith('//')) {
    const slash = rest.indexOf('/', 2)
    const host = slash < 0 ? rest.slice(2) : rest.slice(2, slash)
    if (host && host.toLowerCase() !== 'localhost') {
      // The reason is also logged. It names the host only when that is a plain host name: a user name
      // and password before an "@", or anything else in that place, stays out of it.
      return { kind: 'invalid', why: /^[\w.:[\]-]+$/.test(host) ? `the file is on another computer (${cut(host, 80)})` : 'the file is on another computer' }
    }
    at = slash < 0 ? '' : rest.slice(slash)
  }
  if (!at.startsWith('/')) return { kind: 'invalid', why: 'the file URL does not hold an absolute path' }
  at = at.replace(/[?#].*$/, '') // a query or fragment is not part of the file's name; a "?" or "#" that is arrives as %3F or %23
  if (/%2f/i.test(at)) return { kind: 'invalid', why: 'the file URL holds an encoded "/"' } // one name must not mean another path
  let decoded
  try {
    decoded = decodeURIComponent(at)
  } catch (_) {
    return { kind: 'invalid', why: 'the file URL is not valid percent-encoding' }
  }
  if (CONTROL.test(decoded)) return { kind: 'invalid', why: 'the file name holds control characters' }
  return { kind: 'file', path: decoded }
}

/**
 * May a request from another client be performed at all? Returns null for yes, or the refusal to
 * answer with. `enabled` is the Remote Control setting, named `setting`; `principal` is how the
 * server identified the requester (never what the requester says about itself); `uid` is the user
 * VS Code runs as. Only a program of that same user, connected over this computer's Unix socket,
 * is served: a paired device, a Tailscale login or an anonymous client never is.
 *
 * `offer` on a refusal says the setting is all that stands in the way, so it is worth telling the
 * person where the setting is. `note` is the reason in a few words, for the log.
 */
function performVerdict({ enabled, principal, uid, setting }) {
  const sameUser = !!principal && principal.kind === 'peer' && Number.isInteger(uid) && principal.uid === uid
  if (!enabled) {
    return {
      code: 'refused',
      message: `Rex Tabs in VS Code is not accepting actions. Turn on Remote Control in VS Code's settings (${setting}).`,
      offer: sameUser,
      note: 'Remote Control is off',
    }
  }
  if (!sameUser) {
    return {
      code: 'refused',
      message: 'Rex Tabs in VS Code performs actions only for programs run by the same user on this computer.',
      offer: false,
      note: 'not a program of this user on this computer',
    }
  }
  return null
}

/**
 * May a file named by a request be opened here? The path means something only on the computer
 * the request came from, so the requester has to be on this one, and the pane it says it runs
 * in must not be on another machine (`paneHostId`, when the pane is known here, against the
 * server's own `serverHostId`). The pane in a request is a hint the server does not check, so it
 * can only narrow what is opened, never widen it.
 */
function fileVerdict({ principal, paneHostId, serverHostId }) {
  if (!principal || principal.transport !== 'unix') return { code: 'refused', message: 'Rex Tabs in VS Code opens files only for programs on this computer.' }
  if (paneHostId && serverHostId && paneHostId !== serverHostId) {
    return { code: 'refused', message: 'That file is on another computer: the pane it was asked from runs on another machine, and Rex Tabs in VS Code opens only files on this one.' }
  }
  return null
}

/** `allow(now)` says whether one more may go ahead, and counts it if so: at most `max` in any `windowMs`. */
function rateLimiter(max, windowMs) {
  const times = []
  return function allow(now) {
    while (times.length && now - times[0] >= windowMs) times.shift()
    if (times.length >= max) return false
    times.push(now)
    return true
  }
}

/**
 * Counts what was started and has not finished. `begin()` says whether one more may start, and
 * counts it if so: at most `max` at a time. `end()` is called once for each that has finished.
 * A link handed to VS Code is finished only when VS Code is: for a web domain it does not trust it
 * first asks the person, and the rate of requests alone would let such questions pile up.
 */
function inFlight(max) {
  let count = 0
  return {
    begin() {
      if (count >= max) return false
      count++
      return true
    },
    end() {
      if (count > 0) count--
    },
    get count() {
      return count
    },
  }
}

/**
 * A URL as it may be written to the log: its scheme and host. Never the path or query, where
 * sign-in codes travel, nor a user name and password. The host ends at a "\" as well: a browser
 * reads one as the "/" that starts the path.
 */
function urlForLog(url) {
  const m = /^([a-z][a-z0-9+.-]*):(?:\/\/([^/\\?#]*))?/i.exec(typeof url === 'string' ? url : '')
  if (!m) return '(not a URL)'
  const host = cut((m[2] || '').replace(/^.*@/, '').replace(/[^\w.:[\]-]/g, '?'), 100)
  const scheme = cut(m[1].toLowerCase(), 32)
  return host ? `${scheme}://${host}` : `${scheme}:`
}

/** Who sent a request, for the log: what the server found out about it, not what it says about itself. */
function requesterForLog(requester) {
  const p = (requester && requester.principal) || {}
  const who = cut(String(p.display || p.kind || 'an unidentified client').replace(UNPRINTABLE, ' '), 60)
  return Number.isInteger(p.pid) ? `${who}, pid ${p.pid}` : who
}

// --- a pane's events ----------------------------------------------------------------

const INFO_EVENTS = new Set(['process_changed', 'program_status_changed', 'program_status_removed', 'title_changed'])

/**
 * What this window does about a pane's event, in one place. Every client attached to the
 * session receives every event, so anything with an effect outside the status bar is done by one
 * client only: the pane's owner (`owned`), which is unique across all Rex clients.
 *
 *   'info'       what runs in the pane, or what it says it is doing, may have changed
 *   'bell'       mark the pane: shown by every window that lists it, unless another client owns
 *                the pane (`elsewhere`). It is in use there, where the bell was heard, and
 *                nothing would tell this window that it was looked at
 *   'progress'   show the progress a program reports: the same
 *   'notify'     show the notification a program asked for: the owner only
 *   'clipboard'  a program copied text: the owner only, and only while this window has no stream
 *                (`stream`) of the pane, because VS Code's emulator already copies what it reads
 *   'ignore'     everything else. url_clicked and selection_copied report what another client's
 *                mouse did, and that client acts on them. child_exited, size_changed and the
 *                rest are acted on elsewhere, or by nobody. So is a name this version does not know.
 */
function eventAction(name, { owned, stream, elsewhere } = {}) {
  if (INFO_EVENTS.has(name)) return 'info'
  if (name === 'bell') return elsewhere ? 'ignore' : 'bell'
  if (name === 'progress_report') return 'progress'
  if (name === 'desktop_notification') return owned ? 'notify' : 'ignore'
  if (name === 'clipboard_written') return owned && !stream ? 'clipboard' : 'ignore'
  return 'ignore'
}

/** A progress_report event as {state, progress}: progress a percentage or null. null when there is nothing to show. */
function progressOf(data) {
  const state = data && data.state
  if (state !== 'set' && state !== 'indeterminate' && state !== 'pause' && state !== 'error') return null // 'remove', and states this version does not know
  const n = data.progress
  const progress = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null
  if (state === 'set' && progress === null) return { state: 'indeterminate', progress: null } // known to be busy, not how far
  return { state, progress }
}

const STATE_ICON = { working: '$(sync~spin)', blocked: '$(bell-dot)', done: '$(check)', error: '$(error)' }

/**
 * The marks on a pane's status bar entry: `prefix` goes before its number and name, `suffix`
 * after them, and `notes` are the tooltip's words for the same. `state` is the program's own
 * report (programState), `bell` whether the pane rang and has not been looked at since,
 * `progress` what progressOf returned. The same picture is never drawn twice in one entry.
 */
function paneBadge({ state, bell, progress } = {}) {
  const icons = []
  const notes = []
  if (bell) {
    if (state !== 'blocked') icons.push('$(bell)') // "waiting for you" is drawn as a bell already
    notes.push('rang the bell')
  }
  if (STATE_ICON[state]) icons.push(STATE_ICON[state])
  let suffix = ''
  if (progress && progress.state) {
    const percent = Number.isFinite(progress.progress) ? `${progress.progress}%` : ''
    if (progress.state === 'set' && percent) {
      suffix = ` ${percent}`
      notes.push(percent)
    } else if (progress.state === 'pause') {
      suffix = ` $(debug-pause)${percent ? ' ' + percent : ''}`
      notes.push(percent ? `paused at ${percent}` : 'paused')
    } else if (progress.state === 'error') {
      suffix = `${state === 'error' ? '' : ' $(error)'}${percent ? ' ' + percent : ''}`
      notes.push(percent ? `failed at ${percent}` : 'failed')
    } else {
      suffix = state === 'working' ? '' : ' $(loading~spin)'
      notes.push('busy')
    }
  }
  return { prefix: icons.length ? icons.join(' ') + ' ' : '', suffix, notes }
}

// --- notifications a program asks for --------------------------------------------------

/**
 * The line to show for a notification a program sent with OSC 9 (body only) or OSC 777 (title and
 * body): "<pane name>: <title>: <body>", or '' when the program sent no words at all.
 *
 * Every part comes from a program, so the line is made harmless before it is shown. Control and
 * invisible characters become spaces. VS Code reads "[label](command:…)" in an extension's
 * notification as a link that runs the command when clicked, so every "](" is broken apart, last
 * of all, when nothing can bring the two characters together again. "$(" would draw an icon. And
 * the line is cut to 300 characters.
 */
function notificationText(name, title, body) {
  const clean = (s) =>
    String(s == null ? '' : s)
      .replace(UNPRINTABLE, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const words = [clean(title), clean(body)].filter(Boolean)
  if (!words.length) return ''
  const line = plain([clean(name) || 'Rex', ...words].join(': ')).replace(/\]\(/g, '] (')
  return Array.from(line).length > MAX_NOTIFICATION ? cut(line, MAX_NOTIFICATION - 1).trimEnd() + '…' : line
}

/**
 * `allow(paneId, text, now)` says whether a notification may be shown, and counts it if so: at
 * most one per pane every `perPaneMs`, and never the same line from the same pane twice
 * within `sameTextMs`. A program in a loop must not be able to bury the window in notifications.
 * The same line from another pane is another notification: two panes that run the same
 * program have the same name and say the same words, and each is waiting for its own answer.
 */
function notifyGate({ perPaneMs = 2000, sameTextMs = 5000 } = {}) {
  const byPane = new Map()
  const byText = new Map()
  return function allow(paneId, text, now) {
    for (const [key, at] of byPane) if (now - at >= perPaneMs) byPane.delete(key)
    for (const [key, at] of byText) if (now - at >= sameTextMs) byText.delete(key)
    const line = JSON.stringify([paneId, text])
    if (byPane.has(paneId) || byText.has(line)) return false
    byPane.set(paneId, now)
    byText.set(line, now)
    return true
  }
}

module.exports = {
  TERMINAL_CREATOR,
  SHELL_FLAVOR,
  CLIENT_ACTIONS,
  socketFromAddress,
  socketCandidates,
  resolveSocket,
  panes,
  paneNumber,
  stepTab,
  stepPane,
  tabPane,
  rootOf,
  rootNamed,
  versionAtLeast,
  plainMessage,
  OWN_ACTIONS,
  ownAction,
  splitRequest,
  pickableActions,
  programName,
  programState,
  paneName,
  cleanLabel,
  expandLabel,
  distinctLabel,
  sessionsLabeled,
  isInside,
  historyLines,
  plain,
  clientLabel,
  paneEnv,
  openTarget,
  performVerdict,
  fileVerdict,
  rateLimiter,
  inFlight,
  urlForLog,
  requesterForLog,
  eventAction,
  progressOf,
  paneBadge,
  notificationText,
  notifyGate,
}
