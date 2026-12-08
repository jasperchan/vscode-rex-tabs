'use strict'
/**
 * Logic that needs neither VS Code nor a Rex server, so it can be unit-tested with plain Node:
 * where the server socket is, how a session view becomes a list of tabs, and how labels are chosen.
 */
const path = require('path')

const TERMINAL_CREATOR = 'com.superlogical.terminal'
const SHELL_FLAVOR = 'com.superlogical.terminal.shell'
const DEFAULT_WINDOW_LABEL = /^Window [0-9a-f]{8}$/ // what the server calls a tab nobody named
const MAX_LABEL = 128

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

/** Text safe to put in a status bar item, where "$(name)" would be drawn as an icon. */
function plain(text) {
  return String(text).replace(/\$\(/g, '$ (')
}

module.exports = {
  TERMINAL_CREATOR,
  SHELL_FLAVOR,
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
  plain,
}
