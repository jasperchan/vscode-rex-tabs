'use strict'
/**
 * Logic that needs neither VS Code nor a Rex server, so it can be unit-tested with plain Node:
 * where the server socket is, how a session view becomes a list of tabs, how labels are chosen,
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
        blockId: b.block_id,
        windowId: w.window_id,
        tab: wi + 1,
        pane: bi + 1,
        paneCount: blocks.length,
        windowLabel: w.label && !DEFAULT_WINDOW_LABEL.test(w.label) ? w.label : '',
        blockLabel: b.label || '',
        owner: b.owner || null, // the client that owns the terminal; null when nobody does
        hostId: b.host_id || '', // the machine the terminal runs on; the server's own host_id for one that sees the server's files
        focusedInWindow: b.block_id === w.focused_block_id,
        inActiveWindow: w.window_id === view.active_window_id,
      })
    })
  })
  return out
}

/** "1" for a tab with one pane, "2.1" / "2.2" for a split tab. */
function paneNumber(p) {
  return p.paneCount > 1 ? `${p.tab}.${p.pane}` : String(p.tab)
}

// Script names that say nothing about the program: the interpreter's own name is no worse.
const GENERIC_SCRIPT = /^(index|main|cli|app|bin|run|start|__main__)$/i

/**
 * The program in the foreground of a terminal, from its `process` method: claude, zsh, vim...
 * A program that is a script (Codex installed with npm runs as `node .../bin/codex`) is named after
 * the script, which Rex reports for interpreters, not after node or python.
 */
function programName(proc) {
  const fg = proc && proc.foreground
  if (!fg || typeof fg !== 'object') return ''
  const name = path.basename(String(fg.argv0 || fg.name || '')).replace(/^-/, '')
  if (name === 'login') return '' // what a new terminal runs for an instant before its shell starts
  if (typeof fg.script === 'string' && fg.script) {
    const script = path.basename(fg.script).replace(/\.(c|m)?(j|t)sx?$|\.py$|\.rb$|\.pl$|\.php$|\.sh$/i, '')
    if (script && !GENERIC_SCRIPT.test(script)) return script
  }
  return name
}

/** One word for what the programs in a terminal say they are doing, from `program_status`. */
function programState(status) {
  const states = ((status && status.records) || []).map((r) => r && r.state)
  return ['blocked', 'error', 'working', 'done'].find((s) => states.includes(s)) || 'idle'
}

/**
 * What to call a pane, as tmux names a window: a name the user gave the tab wins, then the
 * foreground program, then a label the user gave the pane.
 */
function paneName(p, info) {
  if (p && p.windowLabel && p.paneCount === 1) return p.windowLabel
  if (info && info.program) return info.program
  if (p && p.blockLabel && p.blockLabel !== 'shell') return p.blockLabel
  if (p && p.windowLabel) return p.windowLabel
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

// --- what a terminal made here starts with -------------------------------------

/**
 * The environment variables a terminal that Rex Tabs creates starts with, or undefined for none.
 * There is one, ever: CLAUDE_CODE_AUTO_CONNECT_IDE=true, Claude Code's documented switch for
 * connecting to the editor from a terminal it does not recognise as the editor's own. `mode` is the
 * setting: 'on', 'off', or 'auto', which sets it only where the Claude Code extension is installed.
 * Never outside a folder on this machine (`local`): the editor Claude would look for is not there.
 *
 * Nothing else may be added here. A Rex terminal keeps its environment for life and outlives the
 * window, so anything that names this window (a socket, a port, a token) would go stale in it, and
 * anything that makes the terminal claim to be VS Code's own would be untrue.
 */
function terminalEnv({ mode, claudeExtension, local }) {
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
 * the request came from, so the requester has to be on this one, and the terminal it says it runs
 * in must not be on another machine (`blockHostId`, when the terminal is known here, against the
 * server's own `serverHostId`). The block in a request is a hint the server does not check, so it
 * can only narrow what is opened, never widen it.
 */
function fileVerdict({ principal, blockHostId, serverHostId }) {
  if (!principal || principal.transport !== 'unix') return { code: 'refused', message: 'Rex Tabs in VS Code opens files only for programs on this computer.' }
  if (blockHostId && serverHostId && blockHostId !== serverHostId) {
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

// --- a terminal's events ------------------------------------------------------------

const INFO_EVENTS = new Set(['process_changed', 'program_status_changed', 'program_status_removed', 'title_changed'])

/**
 * What this window does about a terminal's event, in one place. Every client attached to the
 * session receives every event, so anything with an effect outside the status bar is done by one
 * client only: the terminal's owner (`owned`), which is unique across all Rex clients.
 *
 *   'info'       what runs in the terminal, or what it says it is doing, may have changed
 *   'bell'       mark the terminal: shown by every window that lists it, unless another client owns
 *                the terminal (`elsewhere`). It is in use there, where the bell was heard, and
 *                nothing would tell this window that it was looked at
 *   'progress'   show the progress a program reports: the same
 *   'notify'     show the notification a program asked for: the owner only
 *   'clipboard'  a program copied text: the owner only, and only while this window has no stream
 *                (`stream`) of the terminal, because VS Code's emulator already copies what it reads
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
 * The marks on a terminal's status bar entry: `prefix` goes before its number and name, `suffix`
 * after them, and `notes` are the tooltip's words for the same. `state` is the program's own
 * report (programState), `bell` whether the terminal rang and has not been looked at since,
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
 * `allow(blockId, text, now)` says whether a notification may be shown, and counts it if so: at
 * most one per terminal every `perPaneMs`, and never the same line from the same terminal twice
 * within `sameTextMs`. A program in a loop must not be able to bury the window in notifications.
 * The same line from another terminal is another notification: two panes that run the same
 * program have the same name and say the same words, and each is waiting for its own answer.
 */
function notifyGate({ perPaneMs = 2000, sameTextMs = 5000 } = {}) {
  const byPane = new Map()
  const byText = new Map()
  return function allow(blockId, text, now) {
    for (const [key, at] of byPane) if (now - at >= perPaneMs) byPane.delete(key)
    for (const [key, at] of byText) if (now - at >= sameTextMs) byText.delete(key)
    const line = JSON.stringify([blockId, text])
    if (byPane.has(blockId) || byText.has(line)) return false
    byPane.set(blockId, now)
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
  terminalEnv,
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
