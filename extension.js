'use strict'
/**
 * Rex Tabs: a Rex session in VS Code. Each pane of the session opens as a VS Code terminal, and
 * the session's tabs are listed in the status bar. (Rex's words: a session has tabs, a tab has
 * panes, and a pane holds a terminal. Its API calls a tab a window and a pane a block.)
 *
 * The extension talks to the local Rex server over its socket (rexlink.js) and starts no
 * program of its own. A Rex terminal lives in the Rex server whatever happens here: closing
 * its VS Code tab only detaches from it.
 */
const vscode = require('vscode')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { StringDecoder } = require('string_decoder')
const rexlink = require('./rexlink')
const core = require('./core')

const NS = 'rexTabs' // prefix of every setting and command, in one place: it is renamed before the first public release
const PROFILE_ID = `${NS}.profile`
const KEY_SESSION = 'sessionId' // workspaceState: the Rex session this workspace is linked to
const KEY_OPEN = 'openTerminals' // workspaceState: [{blockId, column, index, panel, owned}], the terminals to reopen next time
const KEY_ACTIVE = 'activeTerminal' // workspaceState: the blockId of the terminal that was in front
const RETRY_MS = [2000, 5000, 15000, 30000, 60000]
const VIEW_DEBOUNCE_MS = 80
const INFO_DEBOUNCE_MS = 150
const RESIZE_DEBOUNCE_MS = 80
const RETAKE_MIN_MS = 1000
const REATTACH_MS = [500, 1500, 4000]
const OPEN_WAIT_MS = 5000 // how long VS Code gets to start a terminal we created before we replace it
const OPEN_RETRIES = 2
const FILE_WAIT_MS = 3000 // how long a request to open a file waits for the disk, and then for VS Code, before it is answered
const PERFORM_MAX = 10 // requests from other clients performed...
const PERFORM_WINDOW_MS = 10000 // ...in any stretch of this length
const LINKS_WAITING_MAX = 3 // links handed to VS Code that it has not finished with: each may be a question waiting for the person
const TYPED_LOOK_MS = 5000 // how long after typing in a terminal in the panel the person is taken to be looking at it
const CLAUDE_EXTENSION = 'anthropic.claude-code'
const MIN_API_REVISION = 31 // the only revision this has been run against; Rex 1.0.1 speaks it
// Every Rex terminal is created under this name and renamed once VS Code opens it. The zero-width
// space makes it ours alone, so tabs left behind by a restarted extension host can be recognised.
const MARKER_NAME = 'Rex\u200b'
// "No override": VS Code never draws a terminal larger than its tab, so a size no tab reaches leaves
// the tab at its own size. Needed because VS Code's extension host drops the `undefined` that the
// API documents for clearing an override (seen in 1.143: `n && fire(...)`).
const NO_OVERRIDE = { columns: 10000, rows: 10000 }
const STATE_TEXT = { working: 'working', blocked: 'waiting for you', done: 'done', error: 'reported an error' }
const TIMED_OUT = Symbol('timed out')

function isGone(err) {
  return !!err && typeof err.code === 'string' && /(^|_)not_found$/.test(err.code) && err.code !== 'method_not_found'
}

/** What `promise` settles with, or TIMED_OUT if it has not settled after `ms`. */
function within(ms, promise) {
  let timer
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), ms)))
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

function real(p) {
  try {
    return fs.realpathSync(p)
  } catch (_) {
    return p
  }
}

/** The end of a Rex ID: enough to tell terminals apart in the log. */
function short(id) {
  return String(id).slice(-6)
}

const EXIT_REASON = ['unknown', 'window closing', 'process ended', 'closed by user', 'closed by extension']

function isSocket(p) {
  try {
    return fs.statSync(p).isSocket()
  } catch (_) {
    return false
  }
}

// Shown in a terminal once when its output starts being skipped (see RexPty.pace). The leading reset ends an
// escape sequence the output may have stopped in. The repaint that follows clears the line again.
const SKIPPING_NOTICE = '\x1b[0m\r\n\x1b[2m[rex] output is arriving faster than this window draws it; skipping ahead…\x1b[0m\r\n'
const FLOW_LOG_MS = 5000 // between log lines about one terminal's output being skipped

/**
 * One Rex terminal shown in a VS Code terminal. VS Code's own emulator draws it; this only
 * moves bytes between that emulator and the terminal's stream on the Rex server.
 *
 * A Rex terminal has one size, shared by every client that shows it, and one owner, whose size
 * it is and whom Rex asks when a program in the terminal wants something from a client ("rex
 * open"). This window becomes the owner in two ways, and they are kept apart:
 *
 *   by hand (`wantOwn`, claim)  the terminal was opened from the status bar, made with New Tab, or
 *                               typed into. That takes it from whichever client has it.
 *   by itself (takeFree)        the terminal was this window's before a reload or a lost connection
 *                               (`reclaim`), or it became VS Code's active terminal, as when the
 *                               person switches to its tab. That is done only while no client owns
 *                               the terminal, and at once or not at all: nothing waits that could
 *                               take the terminal from a client that claims it later.
 *
 * A tab that was merely restored or reattached asks for its size without taking the terminal from
 * anyone.
 */
class RexPty {
  constructor(controller, blockId, name, wantOwn) {
    this.controller = controller
    this.blockId = blockId
    this.name = name
    this.wantOwn = !!wantOwn // asked for by hand: take the terminal when attaching, whoever owns it
    this.reclaim = false // this window owned the terminal when it was last known: take it back if nobody owns it now
    this.terminal = null // the vscode.Terminal, once VS Code has made it
    this.column = undefined // the editor group its tab is in
    this.index = undefined // and the tab's place in that group
    this.panel = false // in the terminal panel instead of the editor area
    this.term = null // the rexlink stream, while attached
    this.dims = null
    this.laidOut = false // VS Code has laid the tab out, so `dims` is real and not its 80x30 placeholder
    this._initial = null
    this.owned = undefined // whether this window owns the terminal, as far as Rex has said
    this.ownerId = undefined // the owning client, null when nobody owns it
    this.claimPending = false // asked for by hand before VS Code had laid the tab out: take it once the size is known
    this.override = undefined // the owning client's size, while this tab is drawn at that size instead of its own
    this.opened = false
    this.opening = false
    this.closed = false
    this.endedByRex = false
    this.seenInView = false // the session's view has listed this terminal at least once
    this.focusWhenCreated = false
    this.reattachTries = 0
    this.lastTake = 0
    this.typedAt = 0 // when the person last typed in this terminal
    this.recent = controller.testing ? '' : null // the last output, kept only for the test suite
    this._nameUnsent = false
    this._opened = new Promise((resolve) => (this._resolveOpened = resolve))
    this._write = new vscode.EventEmitter()
    this._close = new vscode.EventEmitter()
    this._name = new vscode.EventEmitter()
    this.onDidWrite = this._write.event
    this.onDidClose = this._close.event
    this.onDidChangeName = this._name.event
    this._override = new vscode.EventEmitter()
    this.onDidOverrideDimensions = this._override.event
    this._decoder = new StringDecoder('utf8')
    this._resizeTimer = null
    this._reattachTimer = null
  }

  /** Is `dims` this tab's real size? VS Code hands 80x30 to a terminal it has not laid out yet. */
  sized() {
    return !!this.dims && (this.laidOut || this.dims.columns !== 80 || this.dims.rows !== 30)
  }

  /** Resolves true once VS Code has opened this terminal, false if it is closed first or not opened within `ms`. */
  whenOpened(ms) {
    return Promise.race([this._opened, new Promise((resolve) => setTimeout(() => resolve(false), ms))])
  }

  // --- called by VS Code -------------------------------------------------

  open(initialDimensions) {
    this.opened = true
    this._resolveOpened(true)
    this.controller.log.info(`terminal ${short(this.blockId)}: opened by VS Code (${initialDimensions ? initialDimensions.columns + 'x' + initialDimensions.rows : 'no size yet'})`)
    if (this.endedByRex) {
      setImmediate(() => this._close.fire()) // it ended in Rex before VS Code was listening
      return
    }
    if (this._nameUnsent) {
      // VS Code only listens from now on: a name set before this was never seen.
      this._nameUnsent = false
      setImmediate(() => this._name.fire(this.name))
    }
    if (initialDimensions) this.dims = initialDimensions
    this._initial = initialDimensions || null
    this.attach()
  }

  setDimensions(dimensions) {
    const first = this._initial
    this._initial = null
    this.dims = dimensions
    // VS Code repeats the size it opened the terminal with straight away; that says nothing about a layout.
    if (first && first.columns === dimensions.columns && first.rows === dimensions.rows) return
    this.laidOut = true
    clearTimeout(this._resizeTimer)
    this._resizeTimer = setTimeout(() => this.applySize(), RESIZE_DEBOUNCE_MS)
  }

  handleInput(data) {
    const term = this.term
    if (!term) return
    // The emulator's own replies, focus reports and mouse reports come through here too; only
    // what a person typed says that this window is where the terminal is in use.
    if (rexlink.isUserInput(data)) {
      this.typedAt = Date.now()
      this.claim()
      this.controller.seen(this.blockId)
    }
    term.write(data)
  }

  /** VS Code closed the terminal (the user closed its tab, or the window is closing). Detach; the Rex terminal keeps running. */
  close() {
    if (this.closed) return
    this.closed = true
    this._resolveOpened(false)
    clearTimeout(this._resizeTimer)
    clearTimeout(this._reattachTimer)
    if (this.term) {
      const term = this.term
      this.term = null
      term.dispose()
    }
  }

  // --- stream ------------------------------------------------------------

  async attach() {
    if (this.term || this.opening || this.closed || !this.opened || this.endedByRex) return
    const controller = this.controller
    const link = controller.link
    const sessionId = controller.sessionId
    if (!link || link.closed || !sessionId || controller.adoptedLink !== link) return
    this.opening = true
    const dims = this.sized() ? this.dims : null
    const own = this.wantOwn && !!dims
    try {
      const term = await link.openTerminal({
        sessionId,
        blockId: this.blockId,
        cols: dims ? dims.columns : undefined,
        rows: dims ? dims.rows : undefined,
        own,
      })
      // rexlink starts the terminal's events one turn after openTerminal returns: listen before any await.
      term.on('snapshot', () => {
        this._decoder = new StringDecoder('utf8') // a repaint starts from a reset; a half-received character is sent again
      })
      term.on('data', (buf) => this.output(this._decoder.write(buf)))
      term.on('message', (msg) => {
        if (!msg) return
        if (msg.type === 'child_exited') {
          // Rex reports an exit twice, here and as a block event. This is the one acted on.
          this.notice('the program in this pane has exited') // only seen when Rex keeps the pane open afterwards
        } else if (msg.type === 'resize' && term.size) {
          this.noteOwner(term.size.owner)
          this.fitToOwner()
          this.takeBack(term)
        }
      })
      term.on('close', (info) => this.onStreamClose(term, info))
      term.on('error', (err) => controller.log.warn(`terminal ${short(this.blockId)}: ${err.message}`))
      this.pace(term)
      if (this.closed) {
        term.dispose()
        return
      }
      this.term = term
      this.reattachTries = 0
      controller.log.info(`terminal ${short(this.blockId)}: attached ${own ? `as owner at ${dims.columns}x${dims.rows}` : dims ? `as viewer, asking for ${dims.columns}x${dims.rows}` : 'as viewer'}`)
      if (this.owned === undefined) {
        // Until the stream's first size message: an owner change sends none, so start from the session's view.
        const pane = controller.pane(this.blockId)
        if (own) this.ownerId = link.clientId
        else if (pane) this.setOwner(pane.owner, true)
      }
      if (this.wantOwn && !own) this.claimPending = true // opened by hand before its size was known
      if (this.sized() && (!dims || this.dims.columns !== dims.columns || this.dims.rows !== dims.rows)) this.applySize()
    } catch (err) {
      if (this.closed) return
      if (isGone(err)) {
        this.end() // the Rex terminal no longer exists
      } else {
        controller.log.warn(`could not attach to terminal ${short(this.blockId)}: ${err.message}`)
        this.notice(`could not attach: ${err.message}`)
        this.scheduleReattach()
      }
    } finally {
      this.opening = false
    }
  }

  output(text) {
    if (!text || this.closed) return
    if (this.recent !== null) this.recent = (this.recent + text).slice(-8192)
    this._write.fire(text)
  }

  /**
   * Fit a new stream to VS Code's emulator, which takes whatever it is given and says nothing back.
   *
   * History: VS Code keeps `terminal.integrated.scrollback` lines, so a paint carries no more than that.
   *
   * Flow control (rexlink's OutputFlow): the emulator is asked every so often to acknowledge what it has
   * processed, and its answers come back through handleInput like typing; term.write() takes them out. While
   * the emulator is far behind, the stream is not read, so Rex holds the program, as VS Code does for its own
   * terminals. A program in Rex runs whatever its viewers do, though: a window that does not keep up (hidden
   * or minimised, VS Code draws in bursts with pauses between) holds it for a quarter of a second, a second
   * at most. After that the output is skipped here, with one dim line to say so, and the screen is painted
   * again from Rex once the emulator has caught up, so nothing is missing from the view except the scrolling.
   *
   * This depends on handleInput: every answer of the emulator has to reach term.write(), in any tab, owned
   * or not, whatever else the input is taken for. If none arrives, nothing is ever held or skipped. If they
   * stop after the first, the first large backlog is skipped and the tab shows nothing more until its stream
   * is opened again.
   */
  pace(term) {
    term.historyLines = core.historyLines(vscode.workspace.getConfiguration('terminal.integrated').get('scrollback'))
    // A new stream in the same tab (a reconnect) has the same emulator: once it has answered, the next stream need not wait to see that it does.
    term.setFlow({ hold: () => this.mayHold(term), notice: SKIPPING_NOTICE, proven: this.answered === true })
    term.on('flow', (info) => this.onFlow(term, info))
    term.on('close', () => {
      if (term.flow && term.flow.proven) this.answered = true
    })
  }

  /**
   * May this window make the program wait for its emulator? Only while it owns the terminal, which is where
   * the terminal is in use. A tab that merely shows a terminal (another client owns it, or nobody does)
   * skips output instead of holding a program that is not its own to hold. (Flow control, that is. While a
   * screen is being read for a paint, rexlink leaves any tab's stream unread for up to a second once 1 MiB
   * has arrived meanwhile.)
   *
   * This depends on the ownership code: `owned` is what Rex last said, `term.own` how the stream was opened.
   * If either changes its meaning, tabs change between holding the program and skipping its output.
   */
  mayHold(term) {
    return this.owned === undefined ? term.own : this.owned
  }

  /** Rexlink started or stopped skipping this terminal's output. Logged, but in a long flood (several times a second) only now and then. */
  onFlow(term, info) {
    const flow = term.flow
    const mib = (n) => (n / 1048576).toFixed(1)
    if (info.state === 'dropping') {
      this.flowUnlogged = Date.now() - (this.flowLoggedAt || 0) < FLOW_LOG_MS
      if (this.flowUnlogged) return
      this.flowLoggedAt = Date.now()
      const why = { stalled: 'VS Code stopped keeping up', slow: 'VS Code has not kept up lately', viewer: 'this window does not own it, so its program is not made to wait' }[info.why] || info.why
      this.controller.log.info(`terminal ${short(this.blockId)}: skipping output, ${mib(flow.unacked)} MiB are waiting in VS Code (${why})`)
    } else if (!this.flowUnlogged) {
      this.controller.log.info(`terminal ${short(this.blockId)}: VS Code has caught up; painted again from Rex after skipping ${mib(flow.droppedBytes)} MiB in all`)
    }
  }

  /** Tell Rex this tab's size. It applies if this window owns the terminal or nobody does. */
  async applySize() {
    const term = this.term
    if (!term || this.closed || !this.sized()) return
    const d = this.dims
    if (term.cols !== d.columns || term.rows !== d.rows) await term.resize(d.columns, d.rows)
    if (this.claimPending && this.term === term) {
      this.claimPending = false
      this.claim()
    }
    this.fitToOwner()
  }

  /** Asked for by hand (a click in the status bar): use the terminal in this window, whoever owns it, as soon as the tab's real size is known. */
  use() {
    this.wantOwn = true
    if (this.sized()) this.claim()
    else this.claimPending = true
  }

  /**
   * Rex says who owns the terminal now (an event, or the session's view). The stream cannot be
   * relied on for this: it reports the owner only together with a size change.
   */
  setOwner(owner, quiet) {
    const id = owner || null
    if (this.ownerId === id && this.owned !== undefined) return
    this.noteOwner(id)
    const term = this.term
    // Nobody owns it any more (the client that did has left): a size asked for now applies at once.
    if (!quiet && id === null && term && this.sized()) term.resize(this.dims.columns, this.dims.rows)
    this.fitToOwner()
  }

  /** Record who owns the terminal, and tell the controller when that changes whether it is this window's. */
  noteOwner(owner) {
    const link = this.controller.link
    const was = this.usedHere()
    this.ownerId = owner || null
    this.owned = !!link && this.ownerId === link.clientId
    if (this.usedHere() !== was) this.controller.ownershipChanged(this)
  }

  /**
   * Is this the window where the terminal is in use, as far as is known? Rex's word when it has
   * given one; before that, and while a terminal that was ours is still to be taken back, what
   * this window means to do. The window saves it with its list of open terminals, so that the
   * next window can take back the ones that were its own.
   */
  usedHere() {
    return this.reclaim || (this.owned === undefined ? this.wantOwn : this.owned)
  }

  /**
   * The terminal was this window's when it was last known, before a reload or a lost connection.
   * If nobody owns it now, take it back, so that what a program in it asks of its owner ("rex
   * open", a notification) reaches this window again without anyone typing here first. Decided
   * once per stream, on its first size message, which says who owns the terminal at that moment.
   * A terminal that another client owns by then is left alone: that client took it meanwhile, or
   * Rex itself gave it to the client that had claimed it before this window did, which is what
   * Rex does with a terminal whose owner's connection ends.
   */
  takeBack(term) {
    if (!this.reclaim) return
    this.reclaim = false
    if (this.term !== term || this.closed) return
    if (this.owned === true && !term.own) {
      // Still this window's: only the stream had dropped, and owning a terminal does not depend on
      // its stream. The new stream is told so, or closing the tab would not give the terminal up.
      Promise.resolve()
        .then(() => term.takeOwnership())
        .catch((err) => this.controller.log.warn(`could not keep terminal ${short(this.blockId)}: ${err.message}`))
      return
    }
    if (term.own || term.size.owner != null) {
      this.controller.ownershipChanged(this) // it is whoever's Rex says it is: the saved list must not go on calling it ours
      return
    }
    this.takeFree('it was this window\'s before')
  }

  /**
   * Take the terminal without the person having asked for it here: it was this window's before,
   * or it became VS Code's active terminal. Only while no client owns it, and now or not at all.
   * A claim that waited, say for VS Code to lay the tab out, would be carried out later against
   * whoever owned the terminal by then.
   *
   * No size is sent for a tab VS Code has not laid out, and Rex leaves the size of a terminal
   * that is taken that way as it is. The tab's real size follows from applySize, once it has one.
   */
  takeFree(why) {
    const term = this.term
    if (!term || this.closed || this.ownerId !== null) return
    this.lastTake = Date.now()
    this.controller.log.info(`terminal ${short(this.blockId)}: nobody owns it and ${why}; taking it${term.cols ? '' : ' at the size it has'}`)
    Promise.resolve()
      .then(() => term.takeOwnership())
      .catch((err) => this.controller.log.warn(`could not take terminal ${short(this.blockId)}: ${err.message}`))
  }

  /**
   * While another client owns the terminal (the Rex app, a phone), Rex keeps it at that client's
   * size and everything that arrives is laid out for that size. Draw this tab at that size too, so
   * it reads correctly, and return to the tab's own size once the terminal is ours or nobody's.
   * VS Code only lets a terminal be drawn smaller than its tab, never larger.
   */
  fitToOwner() {
    const term = this.term
    const d = this.dims
    let want
    if (term && term.size && d && this.owned === false) {
      const s = term.size
      if (s.cols !== d.columns || s.rows !== d.rows) want = { columns: s.cols, rows: s.rows }
    }
    const now = this.override
    if ((!want && !now) || (want && now && want.columns === now.columns && want.rows === now.rows)) return
    this.override = want
    if (this.closed || !this.opened) return
    this.controller.log.info(`terminal ${short(this.blockId)}: ${want ? `it is ${want.columns}x${want.rows}${this.ownerId ? ', the size of the client that owns it' : ''}; drawn at that size` : 'drawn at its own size again'}`)
    this._override.fire(want || NO_OVERRIDE)
    this.controller.render()
  }

  /** The terminal is being used in this window: make this tab's size the terminal's size. */
  claim() {
    this.wantOwn = true
    if (this.dims) this.laidOut = true // it is being used here, so the size VS Code gave is the one on screen
    const term = this.term
    const link = this.controller.link
    if (!term || !link || !this.sized()) return
    if (this.owned === true) return
    if (term.own && this.owned === undefined) return // attached as owner a moment ago; its first size message is still to come
    if (Date.now() - this.lastTake < RETAKE_MIN_MS) return
    this.lastTake = Date.now()
    const d = this.dims
    Promise.resolve(term.resize(d.columns, d.rows))
      .then(() => (this.term === term ? term.takeOwnership() : undefined))
      .catch((err) => this.controller.log.warn(`could not take terminal ${short(this.blockId)}: ${err.message}`))
  }

  onStreamClose(term, info) {
    if (this.term !== term) return
    this.term = null
    if (this.owned !== undefined) {
      // How the tab comes back follows from what Rex last said, not from what was once asked for by
      // hand. It reattaches as a viewer, and a terminal that was ours is taken back only if nobody
      // owns it by then (takeBack): while the stream is down another client may take it, and Rex
      // itself hands a terminal whose owner's connection ended to the client that claimed it before.
      this.wantOwn = false
      this.reclaim = this.reclaim || this.owned
    }
    this.owned = undefined
    this.ownerId = undefined
    this.claimPending = false
    if (this.closed || info.reason === 'disposed') return
    if (info.reason === 'block_closed') {
      this.end() // closed in Rex: the program exited, or the tab was closed from another client
      return
    }
    this.controller.log.info(`terminal ${short(this.blockId)}: stream ended (${info.reason}${info.wsReason ? ', ' + info.wsReason : ''})`)
    this.notice('disconnected from Rex; reconnecting…')
    this.scheduleReattach()
  }

  /** Try again by ourselves while the control connection is up; when it is down, the controller reattaches us once it is back. */
  scheduleReattach() {
    if (this.closed || this._reattachTimer) return
    const link = this.controller.link
    if (!link || link.closed) return
    if (this.reattachTries >= REATTACH_MS.length) {
      this.notice('still disconnected. Run “Rex: Reconnect” to try again.')
      return
    }
    this._reattachTimer = setTimeout(() => {
      this._reattachTimer = null
      this.attach()
    }, REATTACH_MS[this.reattachTries++])
  }

  /** A dim line of our own in the terminal. The next repaint from Rex clears it. */
  notice(text) {
    if (!this.closed) this._write.fire(`\r\n\x1b[2m[rex] ${text}\x1b[0m\r\n`)
  }

  setName(name) {
    if (!name || name === this.name) return
    this.name = name
    if (this.opened) this._name.fire(name)
    else this._nameUnsent = true
  }

  /**
   * The Rex terminal is gone: have VS Code close the tab. Before VS Code has opened the terminal it
   * is not listening, so open() does it then; a tab that was not created yet is never made.
   */
  end() {
    this.endedByRex = true
    if (!this.closed && this.opened) this._close.fire()
  }
}

class Controller {
  constructor(context) {
    this.context = context
    this.testing = context.extensionMode === vscode.ExtensionMode.Test
    this.version = (context.extension && context.extension.packageJSON.version) || '0.0.0'
    this.channel = vscode.window.createOutputChannel('Rex', { log: true })
    const say = (level) => (message) => {
      if (this.disposed) return
      try {
        this.channel[level](message)
      } catch (_) {
        // the channel can already be closed while the window shuts down
      }
    }
    this.log = { info: say('info'), warn: say('warn'), error: say('error'), show: () => this.channel.show() }
    this.icon = new vscode.ThemeIcon('terminal')
    this.link = null
    this.connecting = null
    this.status = 'idle' // idle | connecting | ready | unreachable | incompatible | unsupported
    this.problem = ''
    this.sessionId = null
    this.view = null
    this.hostId = null // the server's host_id; a terminal with another one runs on another computer
    this.info = new Map() // blockId -> {program, cwd, state}
    this.attention = new Set() // blockIds whose terminal rang its bell and has not been looked at since
    this.progress = new Map() // blockId -> {state, progress}: what a program last reported with OSC 9;4
    this.ptys = new Map() // blockId -> RexPty
    this.items = []
    this.queue = Promise.resolve()
    this.creating = Promise.resolve() // terminals are created one after another, see createInTurn
    this.adoptedLink = null // the connection on which the session is attached; a new connection has to attach again
    this.unopened = new Map() // blockId -> {column, panel}: wanted here, but VS Code would not start their tab
    this.retryCount = 0
    this.retryTimer = null
    this.viewTimer = null
    this.infoTimers = new Map()
    this.layoutTimer = null
    this.declined = false // the user said "not now", unlinked, or the session was closed: don't auto-link again in this window
    this.disposed = false
    this.shuttingDown = false // VS Code has begun closing this window's terminals because the window is closing or reloading
    this.offeredRemoteControl = false // the person was told once in this window that a request was declined because the setting is off
    this.performGate = core.rateLimiter(PERFORM_MAX, PERFORM_WINDOW_MS)
    this.linksWaiting = core.inFlight(LINKS_WAITING_MAX)
    this.notifyGate = core.notifyGate()
    // Everything this window does on behalf of a program or of another Rex client goes through these
    // two objects, and nothing else does. The test suites replace their members to see what was asked for.
    this.opener = {
      // The string itself, not a Uri: VS Code then keeps the link as it was written, escapes included.
      // That is outside the documented API, so a version that will not take a string gets a Uri.
      external: async (url) => {
        try {
          return await vscode.env.openExternal(url)
        } catch (_) {
          return vscode.env.openExternal(vscode.Uri.parse(url, true))
        }
      },
      file: async (file) => {
        const uri = vscode.Uri.file(file)
        try {
          await vscode.window.showTextDocument(uri, { preview: false })
        } catch (_) {
          await vscode.commands.executeCommand('vscode.open', uri) // not text (an image, a notebook): VS Code picks the editor for it
        }
      },
    }
    this.ui = {
      notify: (text, ...buttons) => vscode.window.showInformationMessage(text, ...buttons),
      clipboardWrite: (text) => vscode.env.clipboard.writeText(text), // nothing writes the clipboard yet; the tests check exactly that
    }
  }

  // --- settings and workspace ---------------------------------------------

  cfg(key) {
    return vscode.workspace.getConfiguration(NS).get(key)
  }

  enabled() {
    return this.cfg('enabled') !== false
  }

  autoLink() {
    return this.cfg('autoLink') === 'on'
  }

  folder() {
    const folders = vscode.workspace.workspaceFolders
    return folders && folders.length ? folders[0] : null
  }

  /** The folder as a directory on this machine, where the Rex server runs; undefined for remote and virtual workspaces. */
  localCwd() {
    const f = this.folder()
    return f && f.uri.scheme === 'file' && !vscode.env.remoteName ? f.uri.fsPath : undefined
  }

  parentName() {
    const f = this.folder()
    return f ? path.posix.basename(path.posix.dirname(f.uri.path)) : ''
  }

  wantedLabel() {
    const f = this.folder()
    return core.expandLabel(this.cfg('sessionLabel'), f ? path.posix.basename(f.uri.path) : '', this.parentName())
  }

  linkedId() {
    return this.context.workspaceState.get(KEY_SESSION) || null
  }

  /** A window on another machine or a virtual folder. The Rex server is the one on this computer, so nothing is linked there unasked. */
  isRemote() {
    const f = this.folder()
    return !!vscode.env.remoteName || !f || f.uri.scheme !== 'file'
  }

  /** Is Rex expected in this window? Only then are connection problems worth showing. */
  expected() {
    return this.enabled() && !!this.folder() && (!!this.linkedId() || (this.autoLink() && !this.declined && !this.isRemote()))
  }

  /**
   * What other Rex clients see this window called, and what `rex -C` takes: "vscode:" and the
   * folder's own name, nothing else about the workspace.
   */
  clientLabel() {
    const f = this.folder()
    return core.clientLabel(f ? path.posix.basename(f.uri.path) : '')
  }

  /**
   * What a terminal made here starts with: the workspace folder as its directory, and at most the
   * one variable that lets Claude Code in it find this window (see core.terminalEnv). Both only for
   * a folder on this machine. Rex keeps them with the terminal, whoever uses it later.
   */
  blockOptions() {
    const cwd = this.localCwd()
    const env = core.terminalEnv({ mode: this.cfg('claudeCode.autoConnect'), claudeExtension: !!vscode.extensions.getExtension(CLAUDE_EXTENSION), local: !!cwd })
    const options = {}
    if (cwd) options.cwd = cwd
    if (env) options.env = env
    return options
  }

  /** The block a new session or tab starts with. */
  newBlock() {
    const block = { flavor: core.SHELL_FLAVOR }
    const options = this.blockOptions()
    if (Object.keys(options).length) block.options = options
    return block
  }

  socket() {
    return core.resolveSocket({
      setting: this.cfg('serverSocket'),
      platform: process.platform,
      env: process.env,
      home: os.homedir(),
      uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
      exists: isSocket,
    })
  }

  // --- one thing at a time ---------------------------------------------------

  /** Run `work` after whatever is already running. Starting, linking and unlinking must not interleave. */
  run(work) {
    const next = this.queue.then(() => (this.disposed ? undefined : work()))
    this.queue = next.catch((err) => this.log.error(err && err.stack ? err.stack : String(err)))
    return next
  }

  setStatus(status, problem) {
    this.status = status
    this.problem = problem || ''
    if (problem) this.log.warn(problem)
    this.render()
  }

  // --- connecting ------------------------------------------------------------

  connect() {
    if (this.link && !this.link.closed) return Promise.resolve(this.link)
    if (this.connecting) return this.connecting
    const attempt = (async () => {
      const sock = this.socket()
      if (!sock.path) {
        const why = sock.invalid
          ? `The setting ${NS}.serverSocket is not a socket path or unix:// address.`
          : `No default Rex server socket is known on ${process.platform}. Set ${NS}.serverSocket to the server's socket path.`
        this.setStatus('unsupported', why)
        throw Object.assign(new Error(why), { code: 'REX_UNSUPPORTED' })
      }
      if (this.status !== 'ready') this.setStatus('connecting')
      try {
        const link = await rexlink.connect({
          socketPath: sock.path,
          clientName: 'vscode-rex-tabs',
          clientVersion: this.version,
          clientLabel: this.clientLabel(),
          clientKind: 'other',
          apiMinRevision: MIN_API_REVISION,
        })
        if (this.disposed) {
          link.close()
          throw Object.assign(new Error('extension is shutting down'), { code: 'REX_CLOSED' })
        }
        link.on('event', (ev) => this.onEvent(ev, link))
        link.on('close', (err) => this.onLinkClose(link, err))
        link.on('error', (err) => this.log.warn(`rexlink: ${err.message}`))
        this.link = link
        this.retryCount = 0
        this.hostId = null
        this.progress.clear() // reported to the connection before this one; nothing reads the current progress back
        this.log.info(`connected to the Rex server at ${sock.path} (API revision ${link.apiRevision}) as ${link.clientId}, labelled "${this.clientLabel()}"`)
        this.declareActions(link)
        this.readHost(link)
        return link
      } catch (err) {
        if (this.disposed) throw err
        this.log.warn(`connect: ${err.message}`)
        const cause = err.cause && err.cause.code
        if (err.code === 'REX_INCOMPATIBLE' || err.code === 'REX_PROTOCOL') {
          this.setStatus('incompatible', `This Rex server cannot be used: the extension needs API revision ${MIN_API_REVISION} (Rex 1.0.1) or newer. ${err.message}. Update Rex, then run “Rex: Reconnect”.`)
        } else if (err.code === 'REX_UNREACHABLE' && cause === 'EACCES') {
          this.setStatus('unreachable', `Permission denied on the Rex server socket ${sock.path}.`)
        } else if (err.code === 'REX_UNREACHABLE' && cause === 'ECONNREFUSED') {
          this.setStatus('unreachable', `Nothing is listening at ${sock.path}: the Rex server is not running.`)
        } else if (err.code === 'REX_UNREACHABLE') {
          const elsewhere = sock.source === 'default' ? ` If Rex is running, set ${NS}.serverSocket to its address (“rex server status” shows it).` : ''
          this.setStatus('unreachable', `No Rex server socket at ${sock.path}: Rex is not running or not installed.${elsewhere}`)
        } else {
          this.setStatus('unreachable', `Could not connect to the Rex server: ${err.message}`)
        }
        throw err
      }
    })()
    this.connecting = attempt
    const clear = () => {
      if (this.connecting === attempt) this.connecting = null
    }
    attempt.then(clear, clear)
    return attempt
  }

  /**
   * Tell the server which actions this window performs for other clients. `rex -C <label> actions`
   * then lists them, and the server itself turns away any other name and arguments of the wrong
   * type before they get here. Every connection is a new client to the server, so every
   * connection declares; the list is the same whether Remote Control is on or off, and a request
   * is refused when it arrives.
   *
   * The reply is not looked at, on purpose. It holds the person's key bindings and warnings about
   * them ("unknown action"), which concern the Rex app's actions and must never be shown here.
   */
  declareActions(link) {
    link.call('client.keymap', { actions: core.CLIENT_ACTIONS, server_actions: 'none' }).then(
      () => {},
      (err) => {
        if (!link.closed) this.log.warn(`could not tell Rex which actions this window performs: ${err.message}`)
      },
    )
  }

  /** Learn which machine the server runs on, to tell a terminal on another one when a file is to be opened. */
  readHost(link) {
    link.call('server.status').then(
      (status) => {
        if (this.link === link) this.hostId = (status && status.host_id) || null
      },
      (err) => {
        if (!link.closed) this.log.warn(`could not read the Rex server's status: ${err.message}`)
      },
    )
  }

  onLinkClose(link, err) {
    if (link !== this.link) return
    this.link = null
    this.progress.clear() // a "remove" may be missed while disconnected, and nothing reads the progress back
    if (this.disposed) return
    if (err) this.log.warn(`connection to the Rex server lost: ${err.message}`)
    if (!this.sessionId && !this.expected()) {
      this.setStatus('idle')
      return
    }
    for (const pty of this.ptys.values()) pty.reattachTries = 0
    this.setStatus('unreachable', 'The connection to the Rex server was lost.')
    this.scheduleRetry()
  }

  scheduleRetry() {
    this.clearRetry()
    const wait = RETRY_MS[Math.min(this.retryCount++, RETRY_MS.length - 1)]
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.run(() => this.start())
    }, wait)
  }

  clearRetry() {
    clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  /** Drop the control connection when no session uses it, so an unlinked window holds nothing open. */
  closeLinkIfIdle() {
    if (this.sessionId || !this.link) return
    const link = this.link
    this.link = null
    link.close()
  }

  // --- starting, linking -------------------------------------------------------

  /** Bring this window to where its settings and saved link say it should be. Safe to call again at any time. */
  async start() {
    this.clearRetry()
    if (!this.enabled() || !this.folder()) {
      await this.leave(false)
      this.closeLinkIfIdle()
      this.setStatus('idle')
      return
    }
    const linked = this.linkedId()
    if (this.sessionId && this.sessionId === linked && this.link && !this.link.closed && this.adoptedLink === this.link) {
      this.setStatus('ready')
      return
    }
    if (!linked && (!this.autoLink() || this.declined || this.isRemote())) {
      this.closeLinkIfIdle()
      this.setStatus('idle')
      return
    }
    try {
      await this.connect()
      if (linked) await this.adopt(linked, false)
      else await this.autoLinkNow()
    } catch (err) {
      if (this.status === 'connecting') this.setStatus('unreachable', `Could not reach the Rex session: ${err.message}`)
      if (this.status === 'unreachable') {
        this.scheduleRetry()
        this.render()
      } else if (this.status === 'ready') {
        this.log.warn(`start: ${err.message}`)
      }
    }
  }

  /** Attach to a session and show it. `fresh` means the link was just made, so open a terminal straight away. */
  async adopt(sessionId, fresh) {
    const link = await this.connect()
    let view
    try {
      await link.watchSession(sessionId)
      view = await link.call('session.view', { session_id: sessionId })
    } catch (err) {
      if (isGone(err)) {
        await this.forget('The Rex session linked to this workspace no longer exists.')
        return false
      }
      throw err
    }
    const firstTime = this.ptys.size === 0 // a window showing none of the session's terminals yet, as opposed to a reconnect
    this.sessionId = sessionId
    this.view = view
    this.adoptedLink = link
    await this.context.workspaceState.update(KEY_SESSION, sessionId)
    this.setStatus('ready')
    const live = new Set(core.panes(view).map((p) => p.blockId))
    for (const [blockId, pty] of this.ptys) if (live.has(blockId)) pty.seenInView = true
    for (const blockId of live) this.scheduleInfo(blockId)
    this.reattachAll()
    this.restoreTerminals(fresh, firstTime)
    return true
  }

  /** autoLink is on and this workspace has no session yet: find the one that belongs to this folder, or make it. */
  async autoLinkNow() {
    const link = await this.connect()
    const sessions = (await link.call('session.list')).sessions || []
    const wanted = this.wantedLabel()
    const matches = core.sessionsLabeled(sessions, wanted)
    if (!matches.length) {
      await this.adopt(await this.createSession(wanted), true)
      return
    }
    for (const s of matches) {
      if (await this.sessionIsHere(link, s.session_id)) {
        this.log.info(`linking to the existing Rex session "${s.label}": it has a terminal in this folder`)
        await this.adopt(s.session_id, true)
        return
      }
    }
    // A session carries this folder's name but nothing in it runs here. It may be unrelated: ask, outside the queue.
    this.declined = true
    this.closeLinkIfIdle()
    this.setStatus('idle')
    const use = matches.length === 1 ? 'Use It' : 'Choose…'
    vscode.window
      .showInformationMessage(`A Rex session named “${wanted}” already exists, but none of its panes is in this folder.`, use, 'Create New', 'Not Now')
      .then((choice) => {
        if (choice === 'Use It') return this.linkTo({ id: matches[0].session_id })
        if (choice === 'Choose…') return this.cmdLink()
        if (choice === 'Create New') return this.linkTo({ create: core.distinctLabel(wanted, sessions.map((s) => s.label), this.parentName()) })
        return undefined
      })
      .then(undefined, (err) => {
        if (!this.disposed) this.log.error(String(err && err.stack ? err.stack : err))
      })
  }

  /** Does any terminal of this session run in this workspace's folder? Leaves the session attached only if so. */
  async sessionIsHere(link, sessionId) {
    const cwd = this.localCwd()
    if (!cwd) return false
    const here = real(cwd)
    let found = false
    try {
      await link.watchSession(sessionId)
      const view = await link.call('session.view', { session_id: sessionId })
      for (const p of core.panes(view)) {
        const proc = await link.blockCall(sessionId, p.blockId, 'process').catch(() => null)
        const dirs = [proc && proc.foreground && proc.foreground.cwd].concat(((proc && proc.ancestors) || []).map((a) => a && a.cwd)).filter(Boolean)
        if (dirs.some((d) => core.isInside(here, real(d)))) {
          found = true
          break
        }
      }
    } catch (err) {
      this.log.warn(`could not inspect session ${sessionId}: ${err.message}`)
    }
    if (!found) await link.unwatchSession(sessionId).catch(() => {})
    return found
  }

  async createSession(label) {
    const link = await this.connect()
    const res = await link.call('session.create', { label, initial_windows: [{ layout: { block: this.newBlock() } }] })
    this.log.info(`created the Rex session "${label}" (${res.session_id})`)
    return res.session_id
  }

  /** Link this workspace to an existing session ({id}) or a new one ({create: label}). */
  linkTo(target) {
    return this.run(async () => {
      const link = await this.connect()
      let id = target.id
      if (id && id === this.sessionId) {
        if (this.adoptedLink !== link) await this.adopt(id, false) // the same session, just not attached on this connection yet
        return
      }
      // Have the new session in hand before letting go of the current one: if this fails, nothing changes.
      if (id) {
        try {
          await link.watchSession(id)
          await link.call('session.view', { session_id: id })
        } catch (err) {
          await link.unwatchSession(id).catch(() => {})
          throw err
        }
      } else {
        id = await this.createSession(target.create)
      }
      await this.leave(true)
      this.declined = false
      await this.adopt(id, true)
    }).catch((err) => this.report(err))
  }

  /**
   * Stop showing the current session: close our terminals (the Rex terminals keep running).
   * `forgetLink` also drops the saved link and terminal list; without it they are kept, as when the
   * extension is switched off in settings and may be switched on again.
   */
  async leave(forgetLink) {
    const id = this.sessionId
    const ptys = Array.from(this.ptys.values())
    this.ptys.clear()
    for (const pty of ptys) {
      pty.close()
      if (pty.terminal) pty.terminal.dispose()
    }
    this.sessionId = null
    this.view = null
    this.info.clear()
    this.attention.clear()
    this.progress.clear()
    if (forgetLink) {
      this.unopened.clear()
      await this.context.workspaceState.update(KEY_SESSION, undefined)
      await this.context.workspaceState.update(KEY_OPEN, undefined)
      await this.context.workspaceState.update(KEY_ACTIVE, undefined)
    }
    if (id && this.link && !this.link.closed) await this.link.unwatchSession(id).catch(() => {})
    this.render()
  }

  /** The linked session is gone (killed in Rex, or lost with a server that did not restore it). */
  async forget(message) {
    const had = this.sessionId || this.linkedId()
    this.declined = true
    for (const pty of Array.from(this.ptys.values())) pty.end()
    this.unopened.clear()
    this.sessionId = null
    this.view = null
    this.info.clear()
    this.attention.clear()
    this.progress.clear()
    await this.context.workspaceState.update(KEY_SESSION, undefined)
    await this.context.workspaceState.update(KEY_OPEN, undefined)
    await this.context.workspaceState.update(KEY_ACTIVE, undefined)
    this.closeLinkIfIdle()
    this.setStatus('idle')
    if (had && message) {
      vscode.window.showInformationMessage(message, 'Link to a Session…').then(
        (choice) => choice && this.cmdLink(),
        () => {},
      )
    }
  }

  // --- events from Rex -------------------------------------------------------

  /** `from` is the connection the event arrived on; the test suites leave it out and mean the current one. */
  onEvent(ev, from) {
    const link = from || this.link
    if (ev.type === 'client_perform_requested') {
      // Another client asks this one to do something: "rex open" asks the client that owns the terminal it runs in.
      this.onPerform(link, ev.payload || {})
      return
    }
    if (ev.type === 'client_call_requested' || ev.type === 'client_prompt_requested') {
      // A call to make on another server, or a question to put to the person. Rex sends neither to
      // a client of this kind, but whoever asked is waiting, so it gets its answer at once.
      const callId = ev.payload && ev.payload.call_id
      if (callId && link) {
        const message = ev.type === 'client_prompt_requested' ? 'Rex Tabs for VS Code cannot show this prompt.' : 'Rex Tabs for VS Code makes no calls for other clients.'
        link.call('client.reply', { call_id: callId, error: { code: 'not_supported', message } }).catch((err) => this.log.warn(`could not answer a request from Rex: ${err.message}`))
      }
      return
    }
    if (ev.type === 'event_dropped') {
      // An event was too large to send: read again what it would have changed.
      const dropped = ev.payload || {}
      if (!dropped.session_id || dropped.session_id === this.sessionId) {
        this.scheduleView()
        if (dropped.block_id) this.scheduleInfo(dropped.block_id)
      }
      return
    }
    if (ev.type === 'session_destroyed') {
      if (this.sessionId && ev.payload && ev.payload.session_id === this.sessionId) this.run(() => this.forget('The Rex session linked to this workspace was closed.'))
      return
    }
    if (!this.sessionId || ev.sessionId !== this.sessionId || !ev.event) return
    const type = ev.event.type
    if (type === 'block_event') {
      this.onBlockEvent(ev)
      return
    }
    if (type === 'client_connected' || type === 'client_disconnected') return
    if (type === 'block_owner_changed') {
      const change = ev.event.payload || {}
      const pty = this.ptys.get(change.block_id)
      if (pty) pty.setOwner(change.owner)
      // Another client took the terminal: it is being used there now, and whatever rang has been seen there.
      if (change.owner && link && change.owner !== link.clientId) this.seen(change.block_id)
    }
    this.scheduleView()
  }

  // --- requests from other clients ---------------------------------------------

  /**
   * Answer a client_perform_requested event: exactly once, on the connection it arrived on, and
   * soon. Requests to one client wait in line at the server and the asker gives up after ten
   * seconds, so nothing here waits for a person.
   */
  onPerform(link, req) {
    const callId = req.call_id
    if (!callId || !link) return
    const started = Date.now()
    const action = typeof req.action === 'string' ? req.action.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 128) : ''
    const url = req.args && typeof req.args === 'object' ? req.args.url : undefined
    let answered = false
    const answer = (error) => {
      if (answered) return
      answered = true
      // The log gets the scheme and host at most: a link's path and query can carry a sign-in code.
      const what = `request "${action}"${url === undefined ? '' : ` for ${core.urlForLog(url)}`} from ${core.requesterForLog(req.requester)}`
      const outcome = error ? `${error.code}${error.note ? `, ${error.note}` : ''}` : 'performed'
      this.log.info(`${what}: ${outcome} (${Date.now() - started} ms)`)
      // `result` has to be there, as null, for an action that returns nothing.
      const body = error ? { call_id: callId, error: { code: error.code, message: error.message } } : { call_id: callId, result: null }
      link.call('client.reply', body).catch((err) => {
        // not_found: the asker stopped waiting before this answer. Nothing is left to tell.
        if (isGone(err) || link.closed) this.log.info(`the answer to that request came too late: ${err.message}`)
        else this.log.warn(`could not answer a request from Rex: ${err.message}`)
      })
    }
    this.perform(action, url, req).then(answer, (err) => {
      this.log.error(err && err.stack ? err.stack : String(err))
      answer({ code: 'internal', message: 'Rex Tabs in VS Code failed while handling the request; its log has the details.', note: 'an error in the extension' })
    })
  }

  /**
   * Decide on a request and carry it out. Resolves with null when it was performed, or with the
   * {code, message} to decline it with, as Rex defines the codes: not_supported for what this
   * window does not offer, refused for what it will not do, internal for what it tried and could
   * not. `note` says why, for the log. The asker's message is printed by the rex CLI as it is.
   *
   * One action is offered, client.url.open, which is what `rex open` sends: web and mail links go
   * to VS Code's link opener, and files on this computer open in the editor. Every other scheme
   * is refused, because VS Code hands a link it does not know to the operating system, which
   * starts whatever app claims it without asking.
   */
  async perform(action, url, req) {
    if (action !== 'client.url.open') {
      // Once the server has this window's list of actions it turns other names away itself. This is for a request that gets here before that.
      return { code: 'not_supported', message: `Rex Tabs for VS Code does not offer "${action}"`, note: 'not an action of this window' }
    }
    const principal = req.requester && req.requester.principal
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    const verdict = core.performVerdict({ enabled: this.cfg('remoteControl') === true, principal, uid, setting: `${NS}.remoteControl` })
    if (verdict) {
      if (verdict.offer) this.offerRemoteControl()
      return verdict
    }
    if (!this.performGate(Date.now())) {
      return { code: 'refused', message: `Rex Tabs in VS Code was asked to open more than ${PERFORM_MAX} links or files within ${PERFORM_WINDOW_MS / 1000} seconds. Try again in a moment.`, note: 'too many requests' }
    }
    const target = core.openTarget(url)
    if (target.kind === 'web' || target.kind === 'mail') {
      // VS Code has finished with a link only when it has opened it, and for a web domain it does not
      // trust it asks the person first. A program that goes on asking, however slowly, must not be
      // able to stack up such questions for a person who is away: a few may wait, and no more.
      if (!this.linksWaiting.begin()) {
        return {
          code: 'refused',
          message: `VS Code has not finished opening ${this.linksWaiting.count} links that Rex Tabs handed it before this one; it may be waiting for your answer about them. Try again after that.`,
          note: 'too many links VS Code has not finished with',
        }
      }
      // Not waited for: the asker would give up meanwhile. So the answer says the link was handed over, not that a page is showing.
      Promise.resolve()
        .then(() => this.opener.external(target.url))
        .then(
          (opened) => {
            if (opened === false) this.log.info('a link asked for by another client was not opened: VS Code or the person declined')
          },
          (err) => this.log.warn(`could not open a link asked for by another client: ${err && err.message ? err.message : err}`),
        )
        .then(() => this.linksWaiting.end())
      return null
    }
    if (target.kind === 'file') return this.performOpenFile(target.path, req.block_id, principal)
    if (target.kind === 'other') {
      return { code: 'refused', message: `Rex Tabs opens http, https and mailto links and files on this computer; it does not open "${target.scheme}:" links.`, note: 'a scheme it does not open' }
    }
    return { code: 'refused', message: `Rex Tabs in VS Code cannot open that: ${target.why}.`, note: target.why }
  }

  /** Open a file in this window's editor for another client. Any existing regular file: the asker runs as the same user and could read it anyway. */
  async performOpenFile(file, blockId, principal) {
    const pane = typeof blockId === 'string' ? this.pane(blockId) : undefined
    const verdict = core.fileVerdict({ principal, blockHostId: pane && pane.hostId, serverHostId: this.hostId })
    if (verdict) return { code: verdict.code, message: verdict.message, note: 'a file that is not on this computer' }
    let stat
    try {
      stat = await within(FILE_WAIT_MS, fs.promises.stat(file))
    } catch (err) {
      const missing = err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')
      return { code: 'internal', message: missing ? `No such file: ${file}` : `Cannot read ${file}: ${(err && (err.code || err.message)) || err}`, note: missing ? 'no such file' : 'a file that cannot be read' }
    }
    if (stat === TIMED_OUT) return { code: 'internal', message: `The disk did not answer for ${file} within ${FILE_WAIT_MS / 1000} seconds.`, note: 'the disk did not answer' }
    if (stat.isDirectory()) return { code: 'internal', message: `${file} is a folder. Rex Tabs in VS Code opens files.`, note: 'a folder' }
    if (!stat.isFile()) return { code: 'internal', message: `${file} is not a regular file.`, note: 'not a regular file' }
    const opening = Promise.resolve().then(() => this.opener.file(file))
    const failure = await within(
      FILE_WAIT_MS,
      opening.then(
        () => null,
        (err) => err || new Error('unknown error'),
      ),
    )
    if (failure === TIMED_OUT) {
      // VS Code is still at it (a very large file, a question to the person). The asker is told it worked; a failure after this goes to the log.
      opening.catch((err) => this.log.warn(`could not open a file asked for by another client: ${err && err.message ? err.message : err}`))
      return null
    }
    if (failure) return { code: 'internal', message: `VS Code could not open ${file}: ${failure.message || failure}`, note: 'VS Code could not open the file' }
    return null
  }

  /**
   * A program of this user asked for something and was refused only because Remote Control is
   * off. Say so once in this window, with the way to turn it on: the rex CLI has already printed
   * the refusal and exited, so the person runs the command again afterwards.
   */
  offerRemoteControl() {
    if (this.offeredRemoteControl || this.disposed) return
    this.offeredRemoteControl = true
    const message = `A program asked Rex Tabs to open a link or file, as “rex open” does, and was refused because Remote Control is off. Turning it on (${NS}.remoteControl) lets programs you run on this computer open web links in your browser and files in this window.`
    Promise.resolve()
      .then(() => this.ui.notify(message, 'Turn On', 'Not Now'))
      .then((choice) => (choice === 'Turn On' ? vscode.workspace.getConfiguration(NS).update('remoteControl', true, vscode.ConfigurationTarget.Global) : undefined))
      .then(undefined, (err) => this.log.warn(`could not turn Remote Control on: ${err && err.message ? err.message : err}`))
  }

  // --- a terminal's own events -------------------------------------------------

  /**
   * The client that owns the terminal: Rex's word on the terminal's stream when there is one, else
   * the session's view. null when nobody owns it, undefined when that is not known.
   */
  ownerOf(blockId) {
    const pty = this.ptys.get(blockId)
    if (pty && pty.owned !== undefined) return pty.ownerId
    const pane = this.pane(blockId)
    return pane ? pane.owner : undefined
  }

  /** Does VS Code's own emulator read this terminal's output right now? */
  hasStream(blockId) {
    const pty = this.ptys.get(blockId)
    return !!pty && !!pty.term
  }

  /**
   * Is the person looking at this terminal? VS Code's "active terminal" is the terminal that had
   * the focus last, and it stays that when a file's tab is brought in front of it or the panel is
   * closed. So the active terminal counts only if it can be seen, in a window that has the focus.
   * In the editor area that is known: its tab is the one in front in the active editor group. For
   * the panel VS Code does not say whether it is open, so a terminal there counts only for a few
   * seconds after the person typed in it.
   */
  lookedAt(blockId) {
    const pty = this.ptys.get(blockId)
    if (!pty || !pty.terminal || pty.terminal !== vscode.window.activeTerminal || vscode.window.state.focused !== true) return false
    return pty.panel ? Date.now() - pty.typedAt < TYPED_LOOK_MS : this.inFront(pty)
  }

  /**
   * Is this terminal's tab the one in front in the active editor group? VS Code does not say which
   * tab belongs to which terminal, so the tab is known as in syncLayout: by its label, which is
   * the terminal's name. (Two terminals of one name cannot both be meant: the caller asks about
   * the active terminal, which is the one whose tab was brought to the front last.)
   */
  inFront(pty) {
    const group = vscode.window.tabGroups.activeTabGroup
    const tab = group && group.activeTab
    return !!tab && !!pty.terminal && tab.input instanceof vscode.TabInputTerminal && tab.label === pty.terminal.name
  }

  /** The person looked at this terminal, or typed in it: its bell mark has done its work. */
  seen(blockId) {
    if (this.attention.delete(blockId)) this.render()
  }

  /** Something changed in what the window shows: if the person is now looking at the active terminal, its bell mark goes. */
  look() {
    const blockId = this.activeBlock()
    if (blockId && this.lookedAt(blockId)) this.seen(blockId)
  }

  /**
   * An event of one terminal. Every client attached to the session gets every one of them, so
   * core.eventAction decides, in one table, which this window acts on and which it leaves alone.
   */
  onBlockEvent(ev) {
    const blockId = ev.blockId
    if (!blockId) return
    // The program that reported progress is gone. (What an exit means for the tab is acted on once, from the stream.)
    if (ev.name === 'child_exited' && this.progress.delete(blockId)) this.render()
    const owner = this.ownerOf(blockId)
    const me = this.link ? this.link.clientId : undefined
    switch (core.eventAction(ev.name, { owned: !!me && owner === me, elsewhere: !!owner && owner !== me, stream: this.hasStream(blockId) })) {
      case 'info':
        // A title says nothing that refreshInfo reads; it is in this group for the day titles are shown.
        if (ev.name !== 'title_changed') this.scheduleInfo(blockId)
        break
      case 'bell':
        // No sound, and VS Code has no way to mark a terminal's tab: the mark goes on the status bar entry.
        // (A terminal another client owns is not marked at all: see core.eventAction.)
        if (this.pane(blockId) && !this.lookedAt(blockId) && !this.attention.has(blockId)) {
          this.attention.add(blockId)
          this.render()
        }
        break
      case 'progress':
        this.onProgress(blockId, ev.data)
        break
      case 'notify':
        this.onNotification(blockId, ev.data || {})
        break
      case 'clipboard':
        // A copy made while this window had no stream of the terminal. Nothing writes the clipboard yet.
        break
      default:
        break
    }
  }

  /** A program reported its progress (OSC 9;4): shown on the terminal's status bar entry until it says to remove it. */
  onProgress(blockId, data) {
    const report = this.pane(blockId) ? core.progressOf(data) : null
    const had = this.progress.get(blockId)
    if (!report) {
      if (this.progress.delete(blockId)) this.render()
      return
    }
    if (had && had.state === report.state && had.progress === report.progress) return
    this.progress.set(blockId, report)
    this.render()
  }

  /**
   * A program asked for a notification (OSC 9 or OSC 777), and this window owns its terminal, so
   * no other VS Code window shows it. VS Code's own emulator ignores both sequences. Not shown
   * while the person is looking at that very terminal (see lookedAt), and never more than one per
   * terminal every two seconds.
   */
  onNotification(blockId, data) {
    if (this.cfg('notifications') === false || !this.pane(blockId) || this.lookedAt(blockId)) return
    const text = core.notificationText(this.nameOf(blockId), data.title, data.body)
    if (!text || !this.notifyGate(blockId, text, Date.now())) return
    Promise.resolve()
      .then(() => this.ui.notify(text, 'Show Terminal'))
      .then((choice) => (choice === 'Show Terminal' && !this.disposed ? this.cmdOpenTerminal(blockId) : undefined))
      .then(undefined, (err) => this.log.warn(`could not show a notification: ${err && err.message ? err.message : err}`))
  }

  scheduleView() {
    if (this.viewTimer) return
    this.viewTimer = setTimeout(() => {
      this.viewTimer = null
      this.refreshView()
    }, VIEW_DEBOUNCE_MS)
  }

  async refreshView() {
    const link = this.link
    const id = this.sessionId
    if (!link || link.closed || !id) return
    try {
      const view = await link.call('session.view', { session_id: id })
      if (id !== this.sessionId) return
      if (this.view && typeof view.revision === 'number' && typeof this.view.revision === 'number' && view.revision < this.view.revision) return // answered late: a newer view is already held
      this.view = view
      const panes = core.panes(view)
      const live = new Set(panes.map((p) => p.blockId))
      for (const p of panes) {
        const pty = this.ptys.get(p.blockId)
        if (pty && pty.term && pty.owned !== undefined) pty.setOwner(p.owner)
      }
      for (const b of Array.from(this.info.keys())) if (!live.has(b)) this.info.delete(b)
      for (const b of Array.from(this.attention)) if (!live.has(b)) this.attention.delete(b)
      for (const p of panes) if (p.owner && p.owner !== link.clientId) this.attention.delete(p.blockId) // in use from another client, should the event that said so have been missed
      for (const b of Array.from(this.progress.keys())) if (!live.has(b)) this.progress.delete(b)
      for (const b of live) if (!this.info.has(b)) this.scheduleInfo(b)
      for (const [b, pty] of Array.from(this.ptys)) {
        if (live.has(b)) pty.seenInView = true
        else if (pty.seenInView) pty.end() // it was in the session and no longer is: closed in Rex, whether or not a stream said so
      }
      for (const b of Array.from(this.unopened.keys())) if (!live.has(b)) this.unopened.delete(b)
      this.render()
      this.renameTerminals()
    } catch (err) {
      if (isGone(err)) this.run(() => this.forget('The Rex session linked to this workspace was closed.'))
      else this.log.warn(`could not read the session: ${err.message}`)
    }
  }

  scheduleInfo(blockId) {
    if (!blockId || this.infoTimers.has(blockId)) return
    this.infoTimers.set(
      blockId,
      setTimeout(() => {
        this.infoTimers.delete(blockId)
        this.refreshInfo(blockId)
      }, INFO_DEBOUNCE_MS),
    )
  }

  /** What runs in a terminal and what it says it is doing: the name and the icon of its tab. */
  async refreshInfo(blockId) {
    const link = this.link
    const id = this.sessionId
    if (!link || link.closed || !id) return
    const [proc, status] = await Promise.all([
      link.blockCall(id, blockId, 'process').catch(() => null),
      link.blockCall(id, blockId, 'program_status').catch(() => null),
    ])
    if (id !== this.sessionId || !this.pane(blockId)) return
    const fg = proc && proc.foreground
    this.info.set(blockId, { program: core.programName(proc), cwd: (fg && fg.cwd) || '', state: core.programState(status) })
    this.render()
    this.renameTerminals()
  }

  pane(blockId) {
    return core.panes(this.view).find((p) => p.blockId === blockId)
  }

  nameOf(blockId) {
    return core.paneName(this.pane(blockId), this.info.get(blockId))
  }

  renameTerminals() {
    for (const [blockId, pty] of this.ptys) if (this.pane(blockId)) pty.setName(this.nameOf(blockId))
  }

  // --- terminals -------------------------------------------------------------

  location(pty, preserveFocus) {
    if (pty.panel) return vscode.TerminalLocation.Panel
    const groups = vscode.window.tabGroups.all.length
    const column = pty.column
    const viewColumn = Number.isInteger(column) && column >= 1 ? Math.min(column, groups + 1) : vscode.ViewColumn.Active
    return { viewColumn, preserveFocus: !!preserveFocus }
  }

  currentColumn() {
    const group = vscode.window.tabGroups.activeTabGroup
    return group ? group.viewColumn : undefined
  }

  makePty(blockId, wantOwn) {
    const pty = new RexPty(this, blockId, this.nameOf(blockId), wantOwn)
    pty.seenInView = !!this.pane(blockId)
    this.ptys.set(blockId, pty)
    this.unopened.delete(blockId)
    return pty
  }

  /**
   * Show a Rex terminal in this window: focus its tab if it is open here, otherwise open one.
   * `background` is for tabs the window reopens by itself: they take neither the focus nor the
   * terminal's size, and the terminal itself only if it was this window's before and is nobody's
   * now (`reclaim`).
   */
  openPane(blockId, opts) {
    const o = opts || {}
    let pty = this.ptys.get(blockId)
    if (pty && !pty.closed && !pty.endedByRex) {
      if (!o.background) {
        if (pty.terminal) pty.terminal.show(false)
        else pty.focusWhenCreated = true // still waiting its turn to be created
        pty.use() // asked for by hand: this window is where it is used now
        this.seen(blockId)
      }
      return pty
    }
    pty = this.makePty(blockId, !o.background && !o.view)
    pty.reclaim = !!o.reclaim
    pty.panel = typeof o.panel === 'boolean' ? o.panel : this.cfg('paneLocation') === 'panel'
    pty.column = Number.isInteger(o.column) ? o.column : this.currentColumn()
    this.createInTurn(pty, !!o.background, 0)
    this.saveOpen()
    return pty
  }

  /**
   * Create the VS Code terminal for `pty` once the terminals asked for before it have been started.
   *
   * One at a time, because VS Code can lose a terminal editor that the next one replaces before its
   * emulator exists: its log then says "A container element needs to be set with attachToElement",
   * the tab stays blank, and the pty is never opened. That happens when several are opened at once
   * in a window that is still starting, which is exactly what restoring does. VS Code calling open()
   * is the signal that a terminal has started; one it still fails to start is closed and made again.
   */
  createInTurn(pty, background, attempt) {
    const job = async () => {
      const mine = () => !this.disposed && !pty.closed && this.ptys.get(pty.blockId) === pty
      if (!mine()) return
      if (pty.endedByRex) {
        this.ptys.delete(pty.blockId) // it ended in Rex while waiting its turn: no tab is made for it
        this.saveOpen()
        this.render()
        return
      }
      pty.name = this.nameOf(pty.blockId)
      pty._nameUnsent = true // created under the marker name; open() sends the real one
      const focus = !background || pty.focusWhenCreated
      this.log.info(`terminal ${short(pty.blockId)}: opening "${pty.name}"${focus ? '' : ' in the background'}`)
      pty.terminal = vscode.window.createTerminal({
        name: MARKER_NAME,
        pty,
        location: this.location(pty, !focus),
        iconPath: this.icon,
        isTransient: true,
      })
      if (focus) pty.terminal.show(false)
      this.render()
      if (await pty.whenOpened(OPEN_WAIT_MS)) return
      if (!mine()) return
      const again = attempt < OPEN_RETRIES
      this.log.warn(`terminal ${short(pty.blockId)}: VS Code did not start it within ${OPEN_WAIT_MS / 1000} s; ${again ? 'replacing it' : 'giving up for now'}`)
      const dead = pty.terminal
      this.ptys.delete(pty.blockId)
      pty.close()
      dead.dispose()
      if (again) {
        const next = this.makePty(pty.blockId, pty.wantOwn)
        next.reclaim = pty.reclaim
        next.column = pty.column
        next.panel = pty.panel
        this.createInTurn(next, background, attempt + 1)
      } else {
        this.unopened.set(pty.blockId, { column: pty.column, panel: pty.panel, owned: pty.usedHere() }) // still wanted: the next window start tries again
      }
      this.saveOpen()
      this.render()
    }
    this.creating = this.creating.then(job).catch((err) => this.log.error(err && err.stack ? err.stack : String(err)))
    return this.creating
  }

  /**
   * VS Code keeps a terminal's tab when the extension host that was drawing it restarts ("Restart
   * Extensions", an extension update, a crash), though nothing is behind the tab any more. Such a
   * tab is closed: the restore that follows opens a live one. It is recognised by the name every Rex
   * terminal is created under, and by having neither a program nor one of our ptys behind it.
   */
  isLeftover(terminal) {
    const o = terminal.creationOptions || {}
    return o.name === MARKER_NAME && !o.pty && !o.shellPath
  }

  closeLeftovers() {
    for (const terminal of vscode.window.terminals) {
      if (!this.isLeftover(terminal)) continue
      this.log.info(`closing the Rex tab "${terminal.name}", left over from before the extension restarted`)
      terminal.dispose()
    }
  }

  /** A terminal has appeared: one VS Code made from our profile, or a leftover announced late. */
  onTerminalOpened(terminal) {
    if (this.isLeftover(terminal)) {
      terminal.dispose()
      return
    }
    const made = terminal.creationOptions && terminal.creationOptions.pty
    if (!(made instanceof RexPty) || made.terminal) return
    made.terminal = terminal
    made.column = this.currentColumn()
    this.saveOpen()
    this.scheduleLayoutSync()
    this.render()
  }

  onTerminalClosed(terminal) {
    for (const [blockId, pty] of this.ptys) {
      if (pty.terminal !== terminal) continue
      this.ptys.delete(blockId)
      const reason = terminal.exitStatus && terminal.exitStatus.reason
      const shutdown = reason === vscode.TerminalExitReason.Shutdown
      if (shutdown) this.shuttingDown = true
      this.log.info(`terminal ${short(blockId)}: ${pty.endedByRex ? 'ended in Rex, tab closed' : shutdown ? 'tab closed with the window' : 'tab closed; the Rex terminal keeps running'}`)
      pty.close()
      // A window that is closing keeps its list, so the same terminals come back when it reopens.
      if (!shutdown && !this.disposed) this.saveOpen()
      this.render()
      return
    }
  }

  /**
   * Record which terminals this window should show: those open or about to be, and those VS Code
   * would not start. `owned` says the terminal was in use in this window, so that the window that
   * reopens it can take it back if no other client has it by then.
   */
  saveOpen() {
    // A window that is closing loses its terminals one by one, and what happens to the rest meanwhile
    // (another becomes the active one, an owner changes) is not the person's doing. The list written
    // before that is the one to come back to.
    if (this.shuttingDown) return Promise.resolve()
    const list = Array.from(this.ptys.values())
      .filter((p) => !p.closed && !p.endedByRex)
      .map((p) => ({ blockId: p.blockId, column: p.column, index: p.index, panel: p.panel, owned: p.usedHere() }))
    for (const [blockId, at] of this.unopened) list.push({ blockId, column: at.column, panel: at.panel, owned: !!at.owned })
    return this.context.workspaceState.update(KEY_OPEN, list)
  }

  /** A terminal became this window's, or stopped being it: say so in the saved list, which the next reload reads. */
  ownershipChanged(pty) {
    if (this.disposed || pty.closed || this.ptys.get(pty.blockId) !== pty) return
    this.saveOpen()
  }

  /**
   * Reopen the terminals this window had open, as far as they still exist in Rex. Only a window that
   * shows none yet does this (`firstTime`); a reconnect leaves the tabs and their order alone.
   */
  restoreTerminals(fresh, firstTime) {
    if (!this.view) return
    const live = core.panes(this.view)
    const ids = new Set(live.map((p) => p.blockId))
    let restored = 0
    if (firstTime && this.cfg('restorePanes') !== false) {
      const saved = this.context.workspaceState.get(KEY_OPEN)
      const place = (item) => [item.panel ? 1 : 0, Number.isInteger(item.column) ? item.column : 99, Number.isInteger(item.index) ? item.index : 999]
      const inOrder = (Array.isArray(saved) ? saved : []).filter(Boolean).sort((a, b) => {
        const x = place(a)
        const y = place(b)
        return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
      })
      for (const item of inOrder) {
        if (!ids.has(item.blockId) || this.ptys.has(item.blockId)) continue
        this.openPane(item.blockId, { column: item.column, panel: item.panel, background: true, reclaim: item.owned === true })
        restored++
      }
    }
    if (fresh && !this.ptys.size && live.length) {
      const first = live.find((p) => p.inActiveWindow && p.focusedInWindow) || live[0]
      this.openPane(first.blockId, { view: true }) // shown and focused, but the user did not pick this terminal: typing in it takes it
    } else if (restored) {
      const front = this.context.workspaceState.get(KEY_ACTIVE)
      this.creating = this.creating.then(() => {
        const pty = front && this.ptys.get(front)
        if (pty && pty.terminal && !pty.closed && !this.disposed) pty.terminal.show(true)
      })
    }
    this.saveOpen() // also drops the entries whose terminal was closed in Rex meanwhile
  }

  /**
   * VS Code has another active terminal: the person switched to it, or VS Code chose it because
   * the one before was closed. Remember which Rex terminal it is, to put it in front again after
   * a restore, and drop its bell mark if it is being looked at. If no client owns it, this window
   * takes it, since it is the one in use here and nobody else is using it; one that another client
   * owns still takes typing or a click.
   *
   * Not while the window is closing: VS Code then makes each remaining terminal the active one
   * in turn, and the terminal to come back to is the one that was in front before that.
   */
  onActiveTerminal() {
    const blockId = this.activeBlock()
    if (blockId && !this.disposed && !this.shuttingDown) {
      this.context.workspaceState.update(KEY_ACTIVE, blockId)
      this.ptys.get(blockId).takeFree('it became the active terminal here')
      this.look()
    }
    this.render()
  }

  /** The window has the focus again: the terminal in front, if one is, is being looked at. */
  onWindowState(state) {
    if (state && state.focused) this.look()
  }

  /** Tabs were opened, closed, moved or brought to the front. */
  onTabsChanged() {
    this.scheduleLayoutSync()
    this.look()
  }

  scheduleLayoutSync() {
    if (this.disposed || this.layoutTimer) return
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null
      this.syncLayout()
    }, 250)
  }

  /**
   * Note where each Rex terminal's tab is now: which editor group, and where in it, so that a restore
   * puts it back there after the tab was dragged or split to the side.
   *
   * VS Code does not say which tab belongs to which terminal, so tabs are matched by their label,
   * which is the terminal's name. Among terminals of the same name, those whose group still holds
   * a tab of that name stay there, and the terminal in front is taken to be the one that moved.
   */
  syncLayout() {
    if (this.disposed) return
    const spots = new Map() // label -> [{column, index}], one per terminal tab
    for (const group of vscode.window.tabGroups.all) {
      group.tabs.forEach((tab, index) => {
        if (!(tab.input instanceof vscode.TabInputTerminal)) return
        if (!spots.has(tab.label)) spots.set(tab.label, [])
        spots.get(tab.label).push({ column: group.viewColumn, index })
      })
    }
    const front = vscode.window.activeTerminal
    const byName = new Map()
    for (const pty of this.ptys.values()) {
      if (!pty.terminal || pty.closed || pty.panel || !pty.opened) continue
      const name = pty.terminal.name
      if (!byName.has(name)) byName.set(name, [])
      byName.get(name).push(pty)
    }
    let changed = false
    for (const [name, list] of byName) {
      const free = (spots.get(name) || []).slice()
      const moved = []
      for (const pty of list.slice().sort((a, b) => Number(a.terminal === front) - Number(b.terminal === front))) {
        const i = free.findIndex((s) => s.column === pty.column)
        if (i < 0) {
          moved.push(pty)
          continue
        }
        const spot = free.splice(i, 1)[0]
        if (pty.index !== spot.index) {
          pty.index = spot.index
          changed = true
        }
      }
      for (const pty of moved) {
        const spot = free.shift()
        if (!spot) break // its tab is not there (closing, or not shown yet): keep what is known
        this.log.info(`terminal ${short(pty.blockId)}: its tab is now in editor group ${spot.column}`)
        pty.column = spot.column
        pty.index = spot.index
        changed = true
      }
    }
    if (changed) this.saveOpen()
  }

  /** After reconnecting: attach the terminals already open here again, and close those whose Rex terminal is gone. */
  reattachAll() {
    const ids = new Set(core.panes(this.view).map((p) => p.blockId))
    for (const [blockId, pty] of Array.from(this.ptys)) {
      if (!ids.has(blockId)) pty.end()
      else if (!pty.term) pty.attach()
    }
  }

  async newWindow() {
    const link = await this.connect()
    // focus:false: a new tab made here must not switch the tab other Rex clients are looking at.
    const res = await link.call('session.new_window', { session_id: this.sessionId, focus: false, layout: { block: this.newBlock() } })
    const blockId = res.block_ids && res.block_ids[0]
    if (!blockId) throw new Error('Rex created the tab but returned no terminal for it')
    this.scheduleView()
    return blockId
  }

  /** Make sure the workspace has a session attached on the current connection, asking the user to pick one if it has none. */
  async ensureLinked() {
    const attached = () => !!this.sessionId && !!this.link && !this.link.closed && this.adoptedLink === this.link
    if (attached()) return true
    if (!this.folder()) {
      vscode.window.showInformationMessage('Open a folder first: a Rex session is linked to a workspace.')
      return false
    }
    if (this.linkedId()) {
      await this.run(() => this.start())
      if (attached()) return true
      if (this.linkedId()) {
        this.showProblem()
        return false
      }
    }
    await this.cmdLink()
    return attached()
  }

  activeBlock() {
    const active = vscode.window.activeTerminal
    if (!active) return null
    for (const [blockId, pty] of this.ptys) if (pty.terminal === active) return blockId
    return null
  }

  // --- status bar ------------------------------------------------------------

  specs() {
    if (!this.enabled() || !this.folder()) return []
    if (this.status === 'ready' && this.sessionId && this.view) {
      const active = this.activeBlock()
      const label = this.view.label || 'Rex'
      const out = [{ text: `$(terminal) ${core.plain(label)}`, tooltip: `Rex session “${label}”\nClick for actions`, command: `${NS}.menu` }]
      for (const p of core.panes(this.view)) {
        const info = this.info.get(p.blockId) || {}
        const name = core.paneName(p, info)
        const isActive = p.blockId === active
        // The program's own report, then what its terminal did: rang the bell, reported progress.
        const badge = core.paneBadge({ state: info.state, bell: this.attention.has(p.blockId), progress: this.progress.get(p.blockId) })
        const lines = [`${name} (Rex tab ${core.paneNumber(p)})`]
        if (info.cwd) lines.push(info.cwd)
        if (STATE_TEXT[info.state]) lines.push(`${info.program || name}: ${STATE_TEXT[info.state]}`)
        for (const note of badge.notes) lines.push(`${info.program || name}: ${note}`)
        const here = this.ptys.get(p.blockId)
        if (here && here.override) lines.push(`In use from another Rex client at ${here.override.columns}x${here.override.rows}; click or type in it to use it here`)
        lines.push(here ? 'Click to show it' : 'Click to open it here')
        out.push({
          text: `${badge.prefix}${core.paneNumber(p)}:${core.plain(name)}${isActive ? '*' : ''}${badge.suffix}`,
          tooltip: lines.join('\n'),
          command: { command: `${NS}.openPane`, title: 'Open Rex Pane', arguments: [p.blockId] },
          color: info.state === 'blocked' ? new vscode.ThemeColor('terminal.ansiYellow') : isActive ? new vscode.ThemeColor('terminal.ansiGreen') : undefined,
        })
      }
      out.push({ text: '$(add)', tooltip: 'New Rex tab', command: `${NS}.newTab` })
      return out
    }
    if (!this.expected()) return []
    if (this.status === 'connecting') return [{ text: '$(sync~spin) Rex', tooltip: 'Connecting to the Rex server…' }]
    if (this.status === 'unreachable' || this.status === 'incompatible' || this.status === 'unsupported') {
      const next = this.retryTimer ? 'Retrying by itself; click to retry now.' : 'Click to retry.'
      return [{ text: '$(warning) Rex', tooltip: `${this.problem}\n${next}`, command: `${NS}.reconnect`, color: new vscode.ThemeColor('statusBarItem.warningForeground') }]
    }
    return []
  }

  render() {
    if (this.disposed) return
    const specs = this.specs()
    while (this.items.length > specs.length) this.items.pop().dispose()
    specs.forEach((spec, i) => {
      let item = this.items[i]
      if (!item) {
        item = vscode.window.createStatusBarItem(`${NS}.item${i}`, vscode.StatusBarAlignment.Left, 10000 - i)
        item.name = i === 0 ? 'Rex session' : 'Rex tabs'
        this.items.push(item)
        item.show()
      }
      item.text = spec.text
      item.tooltip = spec.tooltip
      item.command = spec.command
      item.color = spec.color
    })
  }

  // --- commands --------------------------------------------------------------

  report(err) {
    this.log.error(err && err.stack ? err.stack : String(err))
    vscode.window.showWarningMessage(`Rex: ${err && err.message ? err.message : err}`)
  }

  showProblem() {
    vscode.window.showWarningMessage(`Rex: ${this.problem || 'not connected to the Rex server.'}`, 'Show Log').then(
      (choice) => choice && this.log.show(),
      () => {},
    )
  }

  async cmdLink() {
    if (!this.folder()) {
      vscode.window.showInformationMessage('Open a folder first: a Rex session is linked to a workspace.')
      return
    }
    let sessions
    try {
      const link = await this.connect()
      sessions = (await link.call('session.list')).sessions || []
    } catch (_) {
      this.showProblem()
      return
    }
    const wanted = this.wantedLabel()
    const fresh = core.distinctLabel(wanted, sessions.map((s) => s.label), this.parentName())
    const picks = [{ label: '$(add) New session', description: fresh, create: fresh }]
    if (sessions.length) picks.push({ label: 'Sessions on this Rex server', kind: vscode.QuickPickItemKind.Separator })
    for (const s of sessions) {
      const note = s.session_id === this.sessionId ? 'linked to this workspace' : s.label.toLowerCase() === wanted.toLowerCase() ? 'same name as this folder' : ''
      picks.push({ label: s.label, description: note, id: s.session_id })
    }
    const pick = await vscode.window.showQuickPick(picks, { title: 'Link This Workspace to a Rex Session', placeHolder: 'Its panes open as VS Code terminals, and its tabs appear in the status bar' })
    if (!pick) {
      if (!this.sessionId) this.closeLinkIfIdle()
      return
    }
    await this.linkTo(pick.id ? { id: pick.id } : { create: pick.create })
  }

  cmdUnlink() {
    return this.run(async () => {
      this.declined = true
      this.clearRetry()
      await this.leave(true)
      this.closeLinkIfIdle()
      this.setStatus('idle')
    })
  }

  async cmdNewTab() {
    try {
      if (!(await this.ensureLinked())) return
      this.openPane(await this.newWindow(), {})
    } catch (err) {
      this.report(err)
    }
  }

  async cmdOpenTerminal(blockId) {
    try {
      if (!(await this.ensureLinked())) return
      let target = typeof blockId === 'string' ? blockId : null
      if (!target) {
        const picks = core.panes(this.view).map((p) => ({ label: `${core.paneNumber(p)}: ${this.nameOf(p.blockId)}`, description: (this.info.get(p.blockId) || {}).cwd || '', blockId: p.blockId }))
        const pick = await vscode.window.showQuickPick(picks, { title: 'Open a Rex Pane', placeHolder: 'Pane to show in this window' })
        if (!pick) return
        target = pick.blockId
      }
      if (!this.pane(target)) {
        vscode.window.showInformationMessage('That Rex pane no longer exists.')
        this.scheduleView()
        return
      }
      this.openPane(target, {})
    } catch (err) {
      this.report(err)
    }
  }

  /** End a Rex terminal for good, as opposed to closing its VS Code tab, which only detaches. */
  async cmdCloseTerminal() {
    const blockId = this.activeBlock()
    if (!blockId || !this.sessionId || !this.link) {
      vscode.window.showInformationMessage('Focus the VS Code terminal of a Rex pane first.')
      return
    }
    const name = this.nameOf(blockId)
    const yes = await vscode.window.showWarningMessage(`Close the Rex pane “${name}”?`, { modal: true, detail: 'This closes the pane in Rex and ends the program running in it. Closing only its VS Code terminal leaves it running.' }, 'Close Pane')
    if (yes !== 'Close Pane') return
    try {
      await this.link.call('block.close', { session_id: this.sessionId, block_id: blockId })
    } catch (err) {
      this.report(err)
    }
  }

  async cmdMenu() {
    const picks = [
      { label: '$(add) New Tab', run: () => this.cmdNewTab() },
      { label: '$(terminal) Open a Pane…', run: () => this.cmdOpenTerminal() },
      { label: '$(link) Link to Another Session…', run: () => this.cmdLink() },
      { label: '$(debug-disconnect) Unlink This Workspace', description: 'the session keeps running in Rex', run: () => this.cmdUnlink() },
      { label: '$(output) Show Log', run: () => this.log.show() },
    ]
    const pick = await vscode.window.showQuickPick(picks, { title: `Rex session “${(this.view && this.view.label) || ''}”` })
    if (pick) await pick.run()
  }

  cmdReconnect() {
    this.retryCount = 0
    if (!this.linkedId() && this.autoLink()) this.declined = false
    for (const pty of this.ptys.values()) pty.reattachTries = 0
    return this.run(async () => {
      await this.start()
      if (this.status === 'ready') this.reattachAll()
      else if (this.status !== 'idle') this.showProblem()
      else vscode.window.showInformationMessage('This workspace is not linked to a Rex session. Run “Rex: Link Workspace to a Rex Session”.')
    })
  }

  /**
   * "New Terminal" with the Rex profile: always a new tab in this workspace's session, shown here.
   * Terminals that already exist are opened from the status bar, never by this.
   */
  async provideProfile() {
    if (!(await this.ensureLinked())) throw new Error('This workspace is not linked to a Rex session.')
    await this.creating // let terminals of ours that are being started finish first; VS Code makes this one itself
    const blockId = await this.newWindow()
    const pty = this.makePty(blockId, true)
    pty.panel = vscode.workspace.getConfiguration('terminal.integrated').get('defaultLocation') !== 'editor' // where VS Code puts a new terminal
    pty._nameUnsent = true
    this.creating = this.creating.then(async () => {
      if ((await pty.whenOpened(OPEN_WAIT_MS)) || this.ptys.get(blockId) !== pty) return
      this.log.warn(`terminal ${short(blockId)}: VS Code asked for it through the Rex profile and never opened it`)
      this.ptys.delete(blockId)
      pty.close()
      this.saveOpen()
      this.render()
    })
    this.saveOpen()
    return new vscode.TerminalProfile({ name: MARKER_NAME, pty, iconPath: this.icon, isTransient: true })
  }

  dispose() {
    this.disposed = true
    this.clearRetry()
    clearTimeout(this.viewTimer)
    clearTimeout(this.layoutTimer)
    for (const t of this.infoTimers.values()) clearTimeout(t)
    this.infoTimers.clear()
    for (const pty of this.ptys.values()) pty.close()
    if (this.link) this.link.close()
    this.link = null
    for (const item of this.items) item.dispose()
    this.items = []
    this.channel.dispose()
  }
}

let controller = null

function activate(context) {
  const c = new Controller(context)
  controller = c
  const command = (name, fn) => vscode.commands.registerCommand(`${NS}.${name}`, fn)
  const restart = () => c.run(() => c.start())
  context.subscriptions.push(
    command('link', () => c.cmdLink()),
    command('unlink', () => c.cmdUnlink()),
    command('newTab', () => c.cmdNewTab()),
    command('openPane', (blockId) => c.cmdOpenTerminal(blockId)),
    command('closePane', () => c.cmdCloseTerminal()),
    command('menu', () => c.cmdMenu()),
    command('reconnect', () => c.cmdReconnect()),
    command('showLog', () => c.log.show()),
    vscode.window.registerTerminalProfileProvider(PROFILE_ID, { provideTerminalProfile: () => c.provideProfile() }),
    vscode.window.onDidOpenTerminal((t) => c.onTerminalOpened(t)),
    vscode.window.onDidCloseTerminal((t) => c.onTerminalClosed(t)),
    vscode.window.onDidChangeActiveTerminal(() => c.onActiveTerminal()),
    vscode.window.onDidChangeWindowState((state) => c.onWindowState(state)),
    vscode.window.tabGroups.onDidChangeTabs(() => c.onTabsChanged()),
    vscode.window.tabGroups.onDidChangeTabGroups(() => c.onTabsChanged()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(NS)) return
      if (e.affectsConfiguration(`${NS}.serverSocket`) && c.link) {
        const link = c.link // a different server: drop this connection, and the start below connects to the new one
        c.link = null
        c.sessionId = null
        link.close()
      }
      if (e.affectsConfiguration(`${NS}.autoLink`)) c.declined = false
      restart()
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(restart),
    vscode.workspace.onDidGrantWorkspaceTrust(restart),
    { dispose: () => c.dispose() },
  )
  c.closeLeftovers()
  restart()
  // The test suite drives the controller directly; nothing is exported otherwise.
  return c.testing ? { controller: c, NS } : undefined
}

function deactivate() {
  if (controller) controller.dispose()
  controller = null
}

module.exports = { activate, deactivate }
