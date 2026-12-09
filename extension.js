'use strict'
/**
 * Rex Tabs: a Rex session in VS Code. Each pane of the session opens as a VS Code terminal, and
 * the session's tabs are listed in the status bar.
 *
 * The words, which are the Rex app's: a session has tabs, a tab has one pane or, once it is
 * split, several, and a pane is one program running in Rex with the screen Rex keeps for it. The
 * project uses those words for Rex's things, in names and in text: sessionId, tabId, paneId.
 * What VS Code has keeps VS Code's words, and where a word could be taken either way the name says
 * which: a pane is shown in a terminal (pty.terminal, a vscode.Terminal), a terminal in the editor
 * area has an editor tab (pty.editorTab; a pane's `tab` is the number of its Rex tab), and "window"
 * is the VS Code window. One more thing is called a terminal: rexlink's RexTerminal (pty.term),
 * the client's end of a pane's stream, named after Rex's own terminal inside the pane, whose
 * action is "Clear Terminal". Rex's API says window for a tab and block for a pane. Those two
 * words appear only where the API is spoken: in the names of its methods, fields and events
 * (session.new_window, block_id, block_event).
 *
 * The extension talks to the local Rex server over its socket (rexlink.js) and starts no
 * program of its own. A pane lives in the Rex server whatever happens here: closing its VS Code
 * tab only detaches from it.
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
const KEY_OPEN = 'openPanes' // workspaceState: [{paneId, column, index, panel, owned}], the panes whose terminals are reopened next time
const KEY_ACTIVE = 'activePane' // workspaceState: the ID of the pane that was in front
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
const ARRANGED_MS = 2000 // a focus change this soon after the window itself opened, showed or closed a terminal is its own doing, not the person's
const CLAUDE_EXTENSION = 'anthropic.claude-code'
const CLEAR_ACTION = 'com.superlogical.terminal.clear' // the terminal's own "Clear Terminal": Rex empties the screen and the history it keeps
const TAB_COMMANDS = 9 // rexTabs.client.tab.goto.1 to .9, each a command of its own so that each can be given a key
const NEW_GROUP = { right: 'Right', left: 'Left', up: 'Above', down: 'Below' } // workbench.action.newGroup…
const ASKED_MS = 3000 // how long a pane that a command has asked for stands in for the active terminal, which VS Code changes a moment later
const MOVED_TAB_MS = 1000 // a terminal tab that opened this long before another closed may be the same tab, moved to another editor group
const ACTION_TIMEOUT_MS = 35000 // Rex lets a configuration file action run for 30 s; the link's own limit of 10 s would give up on it first
const CONTEXT_KEYS = ['linked', 'tabActive'] // what a key binding's `when` can ask, as rexTabs.<name>
const MIN_API_REVISION = 31 // the only revision this has been run against; Rex 1.0.1 speaks it
// Every pane's terminal is created under this name and renamed once VS Code opens it. The zero-width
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

/** The end of a Rex ID: enough to tell panes apart in the log. */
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

// Shown in a terminal once when its pane's output starts being skipped (see RexPty.pace). The leading reset
// ends an escape sequence the output may have stopped in. The repaint that follows clears the line again.
const SKIPPING_NOTICE = '\x1b[0m\r\n\x1b[2m[rex] output is arriving faster than this window draws it; skipping ahead…\x1b[0m\r\n'
const FLOW_LOG_MS = 5000 // between log lines about one pane's output being skipped

/**
 * One Rex pane shown in a VS Code terminal. VS Code's own emulator draws it; this only
 * moves bytes between that emulator and the pane's stream on the Rex server.
 *
 * A Rex pane has one size, shared by every client that shows it, and one owner, whose size
 * it is and whom Rex asks when a program in the pane wants something from a client ("rex
 * open"). This window becomes the owner in two ways, and they are kept apart:
 *
 *   by hand (`wantOwn`, claim)  the pane was opened from the status bar, made with New Tab, or
 *                               typed into. That takes it from whichever client has it.
 *   by itself (takeFree)        the pane was this window's before a reload or a lost connection
 *                               (`reclaim`), or its terminal became VS Code's active terminal, as
 *                               when the person switches to its VS Code tab. That is done only
 *                               while no client owns the pane, and at once or not at all: nothing
 *                               waits that could take the pane from a client that claims it later.
 *
 * A terminal that was merely restored or reattached asks for its size without taking the pane from
 * anyone.
 */
class RexPty {
  constructor(controller, paneId, name, wantOwn) {
    this.controller = controller
    this.paneId = paneId
    this.name = name
    this.wantOwn = !!wantOwn // asked for by hand: take the pane when attaching, whoever owns it
    this.reclaim = false // this window owned the pane when it was last known: take it back if nobody owns it now
    this.terminal = null // the vscode.Terminal, once VS Code has made it
    this.column = undefined // the editor group its tab is in
    this.index = undefined // and the tab's place in that group
    this.panel = false // in the terminal panel instead of the editor area
    this.splitOf = null // the panel terminal this one is to be created beside, for a pane split off it here
    this.editorTab = null // its tab in the editor area, once it is known which one that is (Controller.noteEditorTabs); a terminal in the panel has none
    this.hadEditorTab = false // its tab closed while the terminal stayed: moved to another editor group, or into the panel (Controller.syncLayout)
    this.term = null // the rexlink stream, while attached
    this.dims = null
    this.laidOut = false // VS Code has laid the terminal out, so `dims` is real and not its 80x30 placeholder
    this._initial = null
    this.owned = undefined // whether this window owns the pane, as far as Rex has said
    this.ownerId = undefined // the owning client, null when nobody owns it
    this.claimPending = false // asked for by hand before VS Code had laid the terminal out: take the pane once the size is known
    this.focusPending = false // the focus was put on the terminal before it had a size or a stream: take the pane once it has both, if the focus is still on it
    this.override = undefined // the owning client's size, while this terminal is drawn at that size instead of its own
    this.opened = false
    this.opening = false
    this.closed = false
    this.endedByRex = false
    this.seenInView = false // the session's view has listed this pane at least once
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

  /** Is `dims` this terminal's real size? VS Code hands 80x30 to a terminal it has not laid out yet. */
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
    this.controller.log.info(`pane ${short(this.paneId)}: terminal opened by VS Code (${initialDimensions ? initialDimensions.columns + 'x' + initialDimensions.rows : 'no size yet'})`)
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
    // what a person typed says that this window is where the pane is in use.
    if (rexlink.isUserInput(data)) {
      this.typedAt = Date.now()
      this.claim()
      this.controller.seen(this.paneId)
    }
    term.write(data)
  }

  /** VS Code closed the terminal (the user closed its tab, or the window is closing). Detach; the pane keeps running in Rex. */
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
        paneId: this.paneId,
        cols: dims ? dims.columns : undefined,
        rows: dims ? dims.rows : undefined,
        own,
      })
      // rexlink starts the stream's events one turn after openTerminal returns: listen before any await.
      term.on('snapshot', () => {
        this._decoder = new StringDecoder('utf8') // a repaint starts from a reset; a half-received character is sent again
      })
      term.on('data', (buf) => this.output(this._decoder.write(buf)))
      term.on('message', (msg) => {
        if (!msg) return
        if (msg.type === 'child_exited') {
          // Rex reports an exit twice, here and as a pane event. This is the one acted on.
          this.notice('the program in this pane has exited') // only seen when Rex keeps the pane open afterwards
        } else if (msg.type === 'resize' && term.size) {
          this.noteOwner(term.size.owner)
          this.fitToOwner()
          this.takeBack(term)
        }
      })
      term.on('close', (info) => this.onStreamClose(term, info))
      term.on('error', (err) => controller.log.warn(`pane ${short(this.paneId)}: ${err.message}`))
      this.pace(term)
      if (this.closed) {
        term.dispose()
        return
      }
      this.term = term
      this.reattachTries = 0
      controller.log.info(`pane ${short(this.paneId)}: attached ${own ? `as owner at ${dims.columns}x${dims.rows}` : dims ? `as viewer, asking for ${dims.columns}x${dims.rows}` : 'as viewer'}`)
      if (this.owned === undefined) {
        // Until the stream's first size message: an owner change sends none, so start from the session's view.
        const pane = controller.pane(this.paneId)
        if (own) this.ownerId = link.clientId
        else if (pane) this.setOwner(pane.owner, true)
      }
      if (this.wantOwn && !own) this.claimPending = true // opened by hand before its size was known
      if (this.sized() && (this.focusPending || !dims || this.dims.columns !== dims.columns || this.dims.rows !== dims.rows)) this.applySize()
    } catch (err) {
      if (this.closed) return
      if (isGone(err)) {
        this.end() // the pane no longer exists
      } else {
        controller.log.warn(`could not attach to pane ${short(this.paneId)}: ${err.message}`)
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
   * This depends on handleInput: every answer of the emulator has to reach term.write(), in any terminal,
   * its pane owned or not, whatever else the input is taken for. If none arrives, nothing is ever held or
   * skipped. If they stop after the first, the first large backlog is skipped and the terminal shows nothing
   * more until its stream is opened again.
   */
  pace(term) {
    term.historyLines = core.historyLines(vscode.workspace.getConfiguration('terminal.integrated').get('scrollback'))
    // A new stream in the same terminal (a reconnect) has the same emulator: once it has answered, the next stream need not wait to see that it does.
    term.setFlow({ hold: () => this.mayHold(term), notice: SKIPPING_NOTICE, proven: this.answered === true })
    term.on('flow', (info) => this.onFlow(term, info))
    term.on('close', () => {
      if (term.flow && term.flow.proven) this.answered = true
    })
  }

  /**
   * May this window make the program wait for its emulator? Only while it owns the pane, which is where
   * the pane is in use. A terminal that merely shows a pane (another client owns it, or nobody does)
   * skips output instead of holding a program that is not its own to hold. (Flow control, that is. While a
   * screen is being read for a paint, rexlink leaves any pane's stream unread for up to a second once 1 MiB
   * has arrived meanwhile.)
   *
   * This depends on the ownership code: `owned` is what Rex last said, `term.own` how the stream was opened.
   * If either changes its meaning, terminals change between holding the program and skipping its output.
   */
  mayHold(term) {
    return this.owned === undefined ? term.own : this.owned
  }

  /** Rexlink started or stopped skipping this pane's output. Logged, but in a long flood (several times a second) only now and then. */
  onFlow(term, info) {
    const flow = term.flow
    const mib = (n) => (n / 1048576).toFixed(1)
    if (info.state === 'dropping') {
      this.flowUnlogged = Date.now() - (this.flowLoggedAt || 0) < FLOW_LOG_MS
      if (this.flowUnlogged) return
      this.flowLoggedAt = Date.now()
      const why = { stalled: 'VS Code stopped keeping up', slow: 'VS Code has not kept up lately', viewer: 'this window does not own it, so its program is not made to wait' }[info.why] || info.why
      this.controller.log.info(`pane ${short(this.paneId)}: skipping output, ${mib(flow.unacked)} MiB are waiting in VS Code (${why})`)
    } else if (!this.flowUnlogged) {
      this.controller.log.info(`pane ${short(this.paneId)}: VS Code has caught up; painted again from Rex after skipping ${mib(flow.droppedBytes)} MiB in all`)
    }
  }

  /** Tell Rex this terminal's size. It applies if this window owns the pane or nobody does. */
  async applySize() {
    const term = this.term
    if (!term || this.closed || !this.sized()) return
    const d = this.dims
    if (term.cols !== d.columns || term.rows !== d.rows) await term.resize(d.columns, d.rows)
    if ((this.claimPending || this.focusPending) && this.term === term) {
      if (this.focusPending && !this.claimPending) this.controller.log.info(`pane ${short(this.paneId)}: the focus is on it here and its terminal has a size now; taking it`)
      this.claimPending = false
      this.focusPending = false
      this.claim()
    }
    this.fitToOwner()
  }

  /** Asked for by hand (a click in the status bar): use the pane in this window, whoever owns it, as soon as its terminal's real size is known. */
  use() {
    this.wantOwn = true
    if (this.sized()) this.claim()
    else this.claimPending = true
  }

  /**
   * The person moved the focus to this terminal's tab (Controller.focusMoved): its pane is in use here, as
   * when they type in it. Take the pane, whoever owns it, at this terminal's size.
   *
   * VS Code names its active terminal before a terminal that was never shown has its first size, and the
   * stream may be down for a moment. The take then waits for both (applySize, attach), and is dropped if the
   * focus leaves the terminal first (Controller.focusMoved): by then the pane may be in use elsewhere.
   */
  focused() {
    if (this.closed || this.endedByRex || this.owned === true) return
    this.focusPending = !this.term || !this.sized()
    if (this.focusPending) return
    this.controller.log.info(`pane ${short(this.paneId)}: the focus is on it here${this.ownerId ? ', and another client owns it' : ''}; taking it`)
    this.claim()
  }

  /**
   * Rex says who owns the pane now (an event, or the session's view). The stream cannot be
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

  /** Record who owns the pane, and tell the controller when that changes whether it is this window's. */
  noteOwner(owner) {
    const link = this.controller.link
    const was = this.usedHere()
    this.ownerId = owner || null
    this.owned = !!link && this.ownerId === link.clientId
    if (this.usedHere() !== was) this.controller.ownershipChanged(this)
  }

  /**
   * Is this the window where the pane is in use, as far as is known? Rex's word when it has
   * given one; before that, and while a pane that was ours is still to be taken back, what
   * this window means to do. The window saves it with its list of open panes, so that the
   * next window can take back the ones that were its own.
   */
  usedHere() {
    return this.reclaim || (this.owned === undefined ? this.wantOwn : this.owned)
  }

  /**
   * The pane was this window's when it was last known, before a reload or a lost connection.
   * If nobody owns it now, take it back, so that what a program in it asks of its owner ("rex
   * open", a notification) reaches this window again without anyone typing here first. Decided
   * once per stream, on its first size message, which says who owns the pane at that moment.
   * A pane that another client owns by then is left alone: that client took it meanwhile, or
   * Rex itself gave it to the client that had claimed it before this window did, which is what
   * Rex does with a pane whose owner's connection ends.
   */
  takeBack(term) {
    if (!this.reclaim) return
    this.reclaim = false
    if (this.term !== term || this.closed) return
    if (this.owned === true && !term.own) {
      // Still this window's: only the stream had dropped, and owning a pane does not depend on
      // its stream. The new stream is told so, or closing the terminal would not give the pane up.
      Promise.resolve()
        .then(() => term.takeOwnership())
        .catch((err) => this.controller.log.warn(`could not keep pane ${short(this.paneId)}: ${err.message}`))
      return
    }
    if (term.own || term.size.owner != null) {
      this.controller.ownershipChanged(this) // it is whoever's Rex says it is: the saved list must not go on calling it ours
      return
    }
    this.takeFree('it was this window\'s before')
  }

  /**
   * Take the pane without the person having asked for it here: it was this window's before, or
   * its terminal became VS Code's active terminal. Only while no client owns it, and now or not
   * at all. A claim that waited, say for VS Code to lay the terminal out, would be carried out
   * later against whoever owned the pane by then.
   *
   * No size is sent for a terminal VS Code has not laid out, and Rex leaves the size of a pane that
   * is taken that way as it is. The terminal's real size follows from applySize, once it has one.
   */
  takeFree(why) {
    const term = this.term
    if (!term || this.closed || this.ownerId !== null) return
    this.lastTake = Date.now()
    this.controller.log.info(`pane ${short(this.paneId)}: nobody owns it and ${why}; taking it${term.cols ? '' : ' at the size it has'}`)
    Promise.resolve()
      .then(() => term.takeOwnership())
      .catch((err) => this.controller.log.warn(`could not take pane ${short(this.paneId)}: ${err.message}`))
  }

  /**
   * While another client owns the pane (the Rex app, a phone), Rex keeps it at that client's size
   * and everything that arrives is laid out for that size. Draw this terminal at that size too, so
   * it reads correctly, and return to the terminal's own size once the pane is ours or nobody's.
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
    this.controller.log.info(`pane ${short(this.paneId)}: ${want ? `it is ${want.columns}x${want.rows}${this.ownerId ? ', the size of the client that owns it' : ''}; drawn at that size` : 'drawn at the size of its terminal again'}`)
    this._override.fire(want || NO_OVERRIDE)
    this.controller.render()
  }

  /** The pane is being used in this window: make this terminal's size the pane's size. */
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
      .catch((err) => this.controller.log.warn(`could not take pane ${short(this.paneId)}: ${err.message}`))
  }

  onStreamClose(term, info) {
    if (this.term !== term) return
    this.term = null
    if (this.owned !== undefined) {
      // How the terminal comes back follows from what Rex last said, not from what was once asked
      // for by hand. It reattaches as a viewer, and a pane that was ours is taken back only if
      // nobody owns it by then (takeBack): while the stream is down another client may take it, and
      // Rex itself hands a pane whose owner's connection ended to the client that claimed it before.
      this.wantOwn = false
      this.reclaim = this.reclaim || this.owned
    }
    this.owned = undefined
    this.ownerId = undefined
    this.claimPending = false
    if (this.closed || info.reason === 'disposed') return
    if (info.reason === 'pane_closed') {
      this.end() // closed in Rex: the program exited, or the pane was closed from another client
      return
    }
    this.controller.log.info(`pane ${short(this.paneId)}: stream ended (${info.reason}${info.wsReason ? ', ' + info.wsReason : ''})`)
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
   * The pane is gone: have VS Code close the terminal. Before VS Code has opened the terminal it
   * is not listening, so open() does it then; a terminal that was not created yet is never made.
   */
  end() {
    this.endedByRex = true
    this.controller.arranged() // VS Code puts the focus on another tab when this one closes: not the person's doing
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
    this.hostId = null // the server's host_id; a pane with another one runs on another computer
    this.info = new Map() // paneId -> {program, cwd, state}
    this.attention = new Set() // paneIds whose pane rang its bell and has not been looked at since
    this.focusAt = null // the pane the focus was on when look() last worked it out, or null (see focusMoved)
    this.lastMade = null // the terminal made last (see noteEditorTabs)
    this.lastInTab = new Map() // a Rex tab's ID -> the pane of it that was the active terminal here last, which is the one "Show Next Tab" and "Go to Tab" show
    this.asked = null // the pane a command has just asked to be shown, which VS Code has not made the active terminal yet (see currentPane)
    this.askedAt = 0
    this.arrangedAt = 0 // when the window itself last opened, showed or closed a terminal (see arranged)
    this.activeWas = vscode.window.activeTerminal // VS Code's active terminal before its last change (see onActiveTerminal)
    this.orphanEditorTab = null // a terminal tab that opened and could not be told to be any terminal's yet (see noteEditorTabs)
    this.orphanAt = 0
    this.progress = new Map() // paneId -> {state, progress}: what a program last reported with OSC 9;4
    this.ptys = new Map() // paneId -> RexPty
    this.items = []
    this.queue = Promise.resolve()
    this.creating = Promise.resolve() // terminals are created one after another, see createInTurn
    this.adoptedLink = null // the connection on which the session is attached; a new connection has to attach again
    this.unopened = new Map() // paneId -> {column, panel}: wanted here, but VS Code would not start their terminal
    this.retryCount = 0
    this.retryTimer = null
    this.viewTimer = null
    this.infoTimers = new Map()
    this.infoAsked = new Map() // paneId -> how often its program was asked for, so that an older answer does not replace a newer one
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
      focused: () => vscode.window.state.focused === true, // does this window have the focus, among all the windows on the screen
      notify: (text, ...buttons) => vscode.window.showInformationMessage(text, ...buttons),
      clipboardWrite: (text) => vscode.env.clipboard.writeText(text), // nothing writes the clipboard yet; the tests check exactly that
      inform: (text) => vscode.window.showInformationMessage(text),
      warn: (text) => vscode.window.showWarningMessage(text),
      pick: (picks, options) => vscode.window.showQuickPick(picks, options),
      setContext: (key, value) => vscode.commands.executeCommand('setContext', key, value),
    }
    this.contextKeys = new Map() // what `when` clauses were last told, by key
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

  /**
   * Every workspace folder that is a directory on this machine, as {name, path}: the places a new
   * tab can start in. One for an ordinary workspace, several for a multi-root one, none for a
   * remote or virtual one. The session itself belongs to the workspace and is named after its
   * first folder (folder()).
   */
  roots() {
    if (vscode.env.remoteName) return []
    return (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === 'file').map((f) => ({ name: f.name, path: f.uri.fsPath }))
  }

  /** The workspace folder that holds a pane's directory, as Rex last reported it; null when it is in none or not known. */
  rootOfPane(paneId) {
    const cwd = paneId ? (this.info.get(paneId) || {}).cwd : ''
    if (!cwd) return null
    // Rex reports the directory with its links followed; a workspace folder may be opened by a path that has some.
    const hit = core.rootOf(this.roots().map((r) => ({ name: r.name, path: real(r.path), root: r })), real(cwd))
    return hit ? hit.root : null
  }

  /**
   * The workspace folder the person is working in, as far as the window can tell: that of the
   * Rex pane the focus is on, else that of the file in the active editor, else that of the Rex
   * pane that is the active terminal. null when none of these says.
   */
  contextRoot() {
    const roots = this.roots()
    const editor = vscode.window.activeTextEditor
    const ofEditor = editor && editor.document.uri.scheme === 'file' ? core.rootOf(roots, editor.document.uri.fsPath) : null
    return this.rootOfPane(this.focusAt) || ofEditor || this.rootOfPane(this.currentPane())
  }

  /**
   * The workspace folder a new tab starts in. With one folder there is nothing to choose. With
   * several, `want` names it (a key binding's argument: a folder's name, path or number, or the
   * folder object the pane list passes); otherwise the person picks, as for VS Code's own new
   * terminal, with the folder they are working in first. Resolves with the folder, with null when
   * the workspace has no folder on this machine, and with undefined when nothing was picked.
   */
  async chooseRoot(want) {
    const roots = this.roots()
    if (roots.length <= 1) return roots[0] || null
    if (want && typeof want === 'object' && typeof want.path === 'string') return roots.find((r) => r.path === want.path) || null
    if (want !== undefined && want !== null) {
      const named = core.rootNamed(roots, want)
      if (named) return named
      const same = typeof want === 'string' ? roots.filter((r) => String(r.name).toLowerCase() === want.toLowerCase()) : []
      if (same.length > 1) this.ui.warn(`Rex: this workspace has ${same.length} folders named “${core.plainMessage(want)}”: ${same.map((r) => core.plainMessage(r.path)).join(', ')}. Name one by its path, or by its place among the folders counted from 1.`)
      else this.ui.warn(`Rex: this workspace has no folder “${core.plainMessage(String(want))}”. Its folders are ${roots.map((r) => core.plainMessage(r.name)).join(', ')}.`)
      return undefined
    }
    const first = this.contextRoot()
    const ordered = first ? [first, ...roots.filter((r) => r.path !== first.path)] : roots
    const pick = await this.ui.pick(
      ordered.map((r) => ({ label: `$(folder) ${core.plain(r.name)}`, description: core.plain(r.path), root: r })),
      { title: 'Rex: New Tab', placeHolder: 'Workspace folder the new tab starts in' },
    )
    return pick ? pick.root : undefined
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
   * What a pane made here starts with: the workspace folder as its directory, and at most the
   * one variable that lets Claude Code in it find this window (see core.paneEnv). Both only for
   * a folder on this machine. Rex keeps them with the pane, whoever uses it later.
   */
  paneOptions(root) {
    const cwd = root ? root.path : this.localCwd()
    const env = core.paneEnv({ mode: this.cfg('claudeCode.autoConnect'), claudeExtension: !!vscode.extensions.getExtension(CLAUDE_EXTENSION), local: !!cwd })
    const options = {}
    if (cwd) options.cwd = cwd
    if (env) options.env = env
    return options
  }

  /** The pane a new session, tab or split starts with, as Rex's API wants it (a "block"). `root` is the workspace folder it starts in; the first one if none is given. */
  newPane(root) {
    const block = { flavor: core.SHELL_FLAVOR }
    const options = this.paneOptions(root)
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

  /** Learn which machine the server runs on, to tell a pane on another one when a file is to be opened. */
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
    const firstTime = this.ptys.size === 0 // a window showing none of the session's panes yet, as opposed to a reconnect
    this.sessionId = sessionId
    this.view = view
    this.adoptedLink = link
    await this.context.workspaceState.update(KEY_SESSION, sessionId)
    this.setStatus('ready')
    const live = new Set(core.panes(view).map((p) => p.paneId))
    for (const [paneId, pty] of this.ptys) if (live.has(paneId)) pty.seenInView = true
    for (const paneId of live) this.scheduleInfo(paneId)
    this.reattachAll()
    this.restorePanes(fresh, firstTime)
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
        this.log.info(`linking to the existing Rex session "${s.label}": it has a pane in this workspace`)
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
      .showInformationMessage(`A Rex session named “${wanted}” already exists, but none of its panes is in this workspace.`, use, 'Create New', 'Not Now')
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

  /** Does any pane of this session run in one of this workspace's folders? Leaves the session attached only if so. */
  async sessionIsHere(link, sessionId) {
    const here = this.roots().map((r) => real(r.path))
    if (!here.length) return false
    let found = false
    try {
      await link.watchSession(sessionId)
      const view = await link.call('session.view', { session_id: sessionId })
      for (const p of core.panes(view)) {
        const proc = await link.paneCall(sessionId, p.paneId, 'process').catch(() => null)
        const dirs = [proc && proc.foreground && proc.foreground.cwd].concat(((proc && proc.ancestors) || []).map((a) => a && a.cwd)).filter(Boolean)
        if (dirs.some((d) => here.some((h) => core.isInside(h, real(d))))) {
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
    const res = await link.call('session.create', { label, initial_windows: [{ layout: { block: this.newPane() } }] })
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
   * Stop showing the current session: close our terminals (the panes keep running in Rex).
   * `forgetLink` also drops the saved link and pane list; without it they are kept, as when the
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
    this.focusAt = null
    this.asked = null
    this.lastInTab.clear()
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
      // Another client asks this one to do something: "rex open" asks the client that owns the pane it runs in.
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
      this.onPaneEvent(ev)
      return
    }
    if (type === 'client_connected' || type === 'client_disconnected') return
    if (type === 'block_owner_changed') {
      const change = ev.event.payload || {}
      const pty = this.ptys.get(change.block_id)
      if (pty) pty.setOwner(change.owner)
      // Another client took the pane: it is being used there now, and whatever rang has been seen there.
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
  async performOpenFile(file, paneId, principal) {
    const pane = typeof paneId === 'string' ? this.pane(paneId) : undefined
    const verdict = core.fileVerdict({ principal, paneHostId: pane && pane.hostId, serverHostId: this.hostId })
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

  // --- a pane's own events -----------------------------------------------------

  /**
   * The client that owns the pane: Rex's word on the pane's stream when there is one, else
   * the session's view. null when nobody owns it, undefined when that is not known.
   */
  ownerOf(paneId) {
    const pty = this.ptys.get(paneId)
    if (pty && pty.owned !== undefined) return pty.ownerId
    const pane = this.pane(paneId)
    return pane ? pane.owner : undefined
  }

  /** Does VS Code's own emulator read this pane's output right now? */
  hasStream(paneId) {
    const pty = this.ptys.get(paneId)
    return !!pty && !!pty.term
  }

  /**
   * Is the person looking at this pane? VS Code's "active terminal" is the terminal that had
   * the focus last, and it stays that when a file's tab is brought in front of it or the panel is
   * closed. So the active terminal counts only if it can be seen, in a window that has the focus.
   * In the editor area that is known: its tab is the one in front in the active editor group. For
   * the panel VS Code does not say whether it is open, so a terminal there counts only for a few
   * seconds after the person typed in it.
   */
  lookedAt(paneId) {
    const pty = this.ptys.get(paneId)
    if (!pty || !pty.terminal || pty.terminal !== vscode.window.activeTerminal || !this.ui.focused()) return false
    return pty.editorTab ? this.inFront(pty) : Date.now() - pty.typedAt < TYPED_LOOK_MS
  }

  /** Is this terminal's tab the one in front in the active editor group? Its own tab, not one of the same name (noteEditorTabs). */
  inFront(pty) {
    const group = vscode.window.tabGroups.activeTabGroup
    return !!pty.editorTab && !!group && group.activeTab === pty.editorTab
  }

  /**
   * Which tab is which terminal's? VS Code does not say: a terminal's tab carries a label and nothing else,
   * and terminals share labels all the time ("zsh", "claude"). Going by the label, a tab that comes to the
   * front would be taken for the tab of another terminal of that name, one VS Code still calls its active
   * terminal until its next event.
   *
   * So the tab itself is remembered: VS Code keeps one object per tab for as long as the tab exists. A
   * pane's terminal is made under a name of its own (MARKER_NAME), one at a time, so the terminal tab that
   * opens under that name belongs to the terminal being made. A tab dragged to another editor group is
   * closed there and opened here, in either order; it is known again by the terminal that has just lost its
   * tab. A terminal whose tab is not known is treated like one in the panel, which has none.
   */
  noteEditorTabs(e) {
    const ptys = Array.from(this.ptys.values()).filter((p) => !p.closed)
    for (const tab of e.closed || []) {
      const pty = ptys.find((p) => p.editorTab === tab)
      if (!pty) {
        if (this.orphanEditorTab === tab) this.orphanEditorTab = null
        continue
      }
      const moved = Date.now() - this.orphanAt < MOVED_TAB_MS ? this.orphanEditorTab : null // one that opened long ago is some other terminal's
      if (moved && pty.terminal && moved.label === pty.terminal.name && moved.group.tabs.includes(moved)) {
        pty.editorTab = moved // opened in its new group before it closed in the old one
        this.orphanEditorTab = null
      } else {
        pty.editorTab = null
        pty.hadEditorTab = true
      }
    }
    for (const tab of e.opened || []) {
      if (!(tab.input instanceof vscode.TabInputTerminal)) continue
      const free = ptys.filter((p) => !p.editorTab)
      let pty
      if (tab.label === MARKER_NAME) {
        pty = free.find((p) => p._nameUnsent) || free.find((p) => p === this.lastMade)
      } else {
        const named = free.filter((p) => p.terminal && p.terminal.name === tab.label)
        const foreign = vscode.window.terminals.some((t) => t.name === tab.label && !ptys.some((p) => p.terminal === t))
        pty = named.find((p) => p.hadEditorTab) || (named.length === 1 && !foreign ? named[0] : undefined)
      }
      if (pty) {
        pty.editorTab = tab
        pty.hadEditorTab = false
      } else {
        this.orphanEditorTab = tab
        this.orphanAt = Date.now()
      }
    }
  }

  /** The person looked at this pane, or typed in it: its bell mark has done its work. */
  seen(paneId) {
    if (this.attention.delete(paneId)) this.render()
  }

  /**
   * Something changed in what the window shows. If the person is now looking at the active terminal, its
   * pane's bell mark goes; and the terminal the focus is on may be another one than before (focusMoved).
   * `activated` says that VS Code has just made another terminal its active one.
   */
  look(activated) {
    const paneId = this.activePane()
    if (paneId && this.lookedAt(paneId)) this.seen(paneId)
    this.focusMoved(this.focusedPane(paneId, !!activated))
  }

  /**
   * The Rex pane the focus is on in this window, as far as VS Code tells: its active terminal's, in a
   * window that has the focus, with its tab in front in the active editor group. A terminal in the panel
   * has no tab, and VS Code does not say whether the panel is in view. So it counts from the moment the
   * person makes it the active terminal until another one is, or the window loses the focus. Coming back
   * to the window does not count for it: its active terminal may be in a panel that is closed.
   */
  focusedPane(paneId, activated) {
    const pty = paneId ? this.ptys.get(paneId) : null
    if (!pty || !pty.terminal || !this.ui.focused()) return null
    if (pty.editorTab) return this.inFront(pty) ? paneId : null
    return activated || this.focusAt === paneId ? paneId : null
  }

  /**
   * The focus is on another terminal than before, or on a terminal again after it was elsewhere: on a
   * file, in another window, in another program. The person put it there, so its pane is in use in
   * this window. Take the pane, whoever owns it, as typing in it would.
   *
   * Not when the window itself has just opened or shown a terminal (a restore, the first terminal of a
   * session), and not when a terminal or the tab in front has just closed, whoever closed it. VS Code then
   * moves the focus by itself, through every terminal a restore opens and to whatever was behind a tab
   * that closed, and that must not take a pane from the client where it is in use. What has the focus
   * by then is only noted, and is taken when the person moves the focus to it again or types.
   */
  focusMoved(at) {
    if (at === this.focusAt) return
    const left = this.focusAt ? this.ptys.get(this.focusAt) : null
    if (left) left.focusPending = false
    this.focusAt = at
    if (!at || this.disposed || this.shuttingDown) return
    if (Date.now() - this.arrangedAt < ARRANGED_MS) return
    const pty = this.ptys.get(at)
    if (pty) pty.focused()
  }

  /** A terminal is being opened or shown without the person having asked just now, or a terminal or the tab in front has closed: where VS Code puts the focus next is not the person's doing. */
  arranged() {
    this.arrangedAt = Date.now()
  }

  /**
   * An event of one pane. Every client attached to the session gets every one of them, so
   * core.eventAction decides, in one table, which this window acts on and which it leaves alone.
   */
  onPaneEvent(ev) {
    const paneId = ev.paneId
    if (!paneId) return
    // The program that reported progress is gone. (What an exit means for the terminal is acted on once, from the stream.)
    if (ev.name === 'child_exited' && this.progress.delete(paneId)) this.render()
    const owner = this.ownerOf(paneId)
    const me = this.link ? this.link.clientId : undefined
    switch (core.eventAction(ev.name, { owned: !!me && owner === me, elsewhere: !!owner && owner !== me, stream: this.hasStream(paneId) })) {
      case 'info':
        // A title says nothing that refreshInfo reads; it is in this group for the day titles are shown.
        if (ev.name !== 'title_changed') this.scheduleInfo(paneId)
        break
      case 'bell':
        // No sound, and VS Code has no way to mark a terminal's tab: the mark goes on the status bar entry.
        // (A pane another client owns is not marked at all: see core.eventAction.)
        if (this.pane(paneId) && !this.lookedAt(paneId) && !this.attention.has(paneId)) {
          this.attention.add(paneId)
          this.render()
        }
        break
      case 'progress':
        this.onProgress(paneId, ev.data)
        break
      case 'notify':
        this.onNotification(paneId, ev.data || {})
        break
      case 'clipboard':
        // A copy made while this window had no stream of the pane. Nothing writes the clipboard yet.
        break
      default:
        break
    }
  }

  /** A program reported its progress (OSC 9;4): shown on the pane's status bar entry until it says to remove it. */
  onProgress(paneId, data) {
    const report = this.pane(paneId) ? core.progressOf(data) : null
    const had = this.progress.get(paneId)
    if (!report) {
      if (this.progress.delete(paneId)) this.render()
      return
    }
    if (had && had.state === report.state && had.progress === report.progress) return
    this.progress.set(paneId, report)
    this.render()
  }

  /**
   * A program asked for a notification (OSC 9 or OSC 777), and this window owns its pane, so
   * no other VS Code window shows it. VS Code's own emulator ignores both sequences. Not shown
   * while the person is looking at that very pane (see lookedAt), and never more than one per
   * pane every two seconds.
   */
  onNotification(paneId, data) {
    if (this.cfg('notifications') === false || !this.pane(paneId) || this.lookedAt(paneId)) return
    const text = core.notificationText(this.nameOf(paneId), data.title, data.body)
    if (!text || !this.notifyGate(paneId, text, Date.now())) return
    Promise.resolve()
      .then(() => this.ui.notify(text, 'Show Terminal'))
      .then((choice) => (choice === 'Show Terminal' && !this.disposed ? this.cmdGoTo(paneId) : undefined))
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
      const live = new Set(panes.map((p) => p.paneId))
      const active = panes.find((p) => p.paneId === this.activePane()) // its terminal may have become the active one before the view listed it
      if (active) this.lastInTab.set(active.tabId, active.paneId)
      for (const p of panes) {
        const pty = this.ptys.get(p.paneId)
        if (pty && pty.term && pty.owned !== undefined) pty.setOwner(p.owner)
      }
      for (const b of Array.from(this.info.keys())) if (!live.has(b)) this.info.delete(b)
      for (const b of Array.from(this.attention)) if (!live.has(b)) this.attention.delete(b)
      for (const p of panes) if (p.owner && p.owner !== link.clientId) this.attention.delete(p.paneId) // in use from another client, should the event that said so have been missed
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

  scheduleInfo(paneId) {
    if (!paneId || this.infoTimers.has(paneId)) return
    this.infoTimers.set(
      paneId,
      setTimeout(() => {
        this.infoTimers.delete(paneId)
        this.refreshInfo(paneId)
      }, INFO_DEBOUNCE_MS),
    )
  }

  /** What runs in a pane and what it says it is doing: the name and the icon of its terminal's tab. */
  async refreshInfo(paneId) {
    const link = this.link
    const id = this.sessionId
    if (!link || link.closed || !id) return
    const asked = (this.infoAsked.get(paneId) || 0) + 1
    this.infoAsked.set(paneId, asked)
    let failed = null
    const [proc, status] = await Promise.all([
      link.paneCall(id, paneId, 'process').catch((err) => {
        failed = err
        return null
      }),
      link.paneCall(id, paneId, 'program_status').catch(() => null),
    ])
    if (id !== this.sessionId || !this.pane(paneId)) return
    if (this.infoAsked.get(paneId) !== asked) return // asked again since: that answer is the newer one, whichever arrives first
    if (failed) {
      // Nothing was learned: what is known stays. A pane nothing is known about yet is asked about
      // again at the session's next change (refreshView), instead of being named "shell" for good.
      this.log.warn(`could not read the program of pane ${short(paneId)}: ${failed.message}`)
      return
    }
    const fg = proc && proc.foreground
    const before = this.info.get(paneId)
    const program = core.programName(proc)
    if (before && before.program && !program) this.log.info(`pane ${short(paneId)}: Rex names no program in it now (it was "${before.program}")`)
    this.info.set(paneId, { program, cwd: (fg && fg.cwd) || '', state: core.programState(status) })
    this.render()
    this.renameTerminals()
  }

  pane(paneId) {
    return core.panes(this.view).find((p) => p.paneId === paneId)
  }

  nameOf(paneId) {
    return core.paneName(this.pane(paneId), this.info.get(paneId))
  }

  renameTerminals() {
    for (const [paneId, pty] of this.ptys) if (this.pane(paneId)) pty.setName(this.nameOf(paneId))
  }

  // --- terminals -------------------------------------------------------------

  location(pty, preserveFocus) {
    if (pty.panel) {
      // Before 1.146 VS Code dropped `parentTerminal` for a terminal that had already opened and put
      // the new one wherever new terminals go by default, which need not be the panel.
      const beside = pty.splitOf
      pty.splitOf = null
      return beside && beside.exitStatus === undefined && core.versionAtLeast(vscode.version, 1, 146) ? { parentTerminal: beside } : vscode.TerminalLocation.Panel
    }
    const groups = vscode.window.tabGroups.all.length
    const column = pty.column
    const viewColumn = Number.isInteger(column) && column >= 1 ? Math.min(column, groups + 1) : vscode.ViewColumn.Active
    return { viewColumn, preserveFocus: !!preserveFocus }
  }

  currentColumn() {
    const group = vscode.window.tabGroups.activeTabGroup
    return group ? group.viewColumn : undefined
  }

  makePty(paneId, wantOwn) {
    const pty = new RexPty(this, paneId, this.nameOf(paneId), wantOwn)
    pty.seenInView = !!this.pane(paneId)
    this.ptys.set(paneId, pty)
    this.unopened.delete(paneId)
    return pty
  }

  /**
   * Show a Rex pane in this window: focus its terminal if it is open here, otherwise open one.
   * `background` is for terminals the window reopens by itself: they take neither the focus nor
   * the pane's size, and the pane itself only if it was this window's before and is nobody's
   * now (`reclaim`).
   */
  openPane(paneId, opts) {
    const o = opts || {}
    if (!o.background && !o.view && paneId !== this.activePane()) {
      this.asked = paneId // asked for by hand: what follows at once is meant for it (currentPane)
      this.askedAt = Date.now()
    }
    let pty = this.ptys.get(paneId)
    if (pty && !pty.closed && !pty.endedByRex) {
      if (!o.background) {
        if (pty.terminal) pty.terminal.show(false)
        else pty.focusWhenCreated = true // still waiting its turn to be created
        pty.use() // asked for by hand: this window is where it is used now
        this.seen(paneId)
      }
      return pty
    }
    pty = this.makePty(paneId, !o.background && !o.view)
    pty.reclaim = !!o.reclaim
    pty.panel = typeof o.panel === 'boolean' ? o.panel : this.cfg('tabLocation') === 'panel'
    pty.splitOf = pty.panel && o.splitOf ? o.splitOf : null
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
      const mine = () => !this.disposed && !pty.closed && this.ptys.get(pty.paneId) === pty
      if (!mine()) return
      if (pty.endedByRex) {
        this.ptys.delete(pty.paneId) // it ended in Rex while waiting its turn: no terminal is made for it
        this.saveOpen()
        this.render()
        return
      }
      pty.name = this.nameOf(pty.paneId)
      pty._nameUnsent = true // created under the marker name; open() sends the real one
      const focus = !background || pty.focusWhenCreated
      this.log.info(`pane ${short(pty.paneId)}: opening "${pty.name}"${focus ? '' : ' in the background'}`)
      if (!pty.wantOwn) this.arranged() // not asked for by hand: VS Code may put the focus on it, which is then not the person's doing
      this.lastMade = pty
      pty.terminal = vscode.window.createTerminal({
        name: MARKER_NAME,
        pty,
        location: this.location(pty, !focus),
        iconPath: this.icon,
        isTransient: true,
      })
      if (focus) pty.terminal.show(false)
      this.render()
      if (await pty.whenOpened(OPEN_WAIT_MS)) {
        if (!pty.wantOwn) this.arranged() // VS Code has started it only now, however long that took
        return
      }
      if (!mine()) return
      const again = attempt < OPEN_RETRIES
      this.log.warn(`pane ${short(pty.paneId)}: VS Code did not start its terminal within ${OPEN_WAIT_MS / 1000} s; ${again ? 'replacing it' : 'giving up for now'}`)
      const dead = pty.terminal
      this.ptys.delete(pty.paneId)
      pty.close()
      if (!again && this.asked === pty.paneId) this.asked = null
      this.arranged()
      dead.dispose()
      if (again) {
        const next = this.makePty(pty.paneId, pty.wantOwn)
        next.reclaim = pty.reclaim
        next.column = pty.column
        next.panel = pty.panel
        this.createInTurn(next, background, attempt + 1)
      } else {
        this.unopened.set(pty.paneId, { column: pty.column, panel: pty.panel, owned: pty.usedHere() }) // still wanted: the next window start tries again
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
   * tab is closed: the restore that follows opens a live one. It is recognised by the name every
   * pane's terminal is created under, and by having neither a program nor one of our ptys behind it.
   */
  isLeftover(terminal) {
    const o = terminal.creationOptions || {}
    return o.name === MARKER_NAME && !o.pty && !o.shellPath
  }

  closeLeftovers() {
    for (const terminal of vscode.window.terminals) {
      if (!this.isLeftover(terminal)) continue
      this.log.info(`closing the terminal "${terminal.name}" of a Rex pane, left over from before the extension restarted`)
      this.arranged()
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
    // Any terminal, ours or not: the one VS Code turns to next was not chosen by the person, least of all
    // while the window is closing, when it goes through each remaining terminal in turn.
    const reason = terminal.exitStatus && terminal.exitStatus.reason
    const shutdown = reason === vscode.TerminalExitReason.Shutdown
    if (shutdown) this.shuttingDown = true
    else this.arranged()
    for (const [paneId, pty] of this.ptys) {
      if (pty.terminal !== terminal) continue
      this.ptys.delete(paneId)
      this.log.info(`pane ${short(paneId)}: ${pty.endedByRex ? 'ended in Rex, terminal closed' : shutdown ? 'terminal closed with the window' : 'terminal closed; the pane keeps running in Rex'}`)
      pty.close()
      // A window that is closing keeps its list, so the same terminals come back when it reopens.
      if (!shutdown && !this.disposed) this.saveOpen()
      this.render()
      return
    }
  }

  /**
   * Record which panes this window should show: those open here or about to be, and those VS Code
   * would not start a terminal for. `owned` says the pane was in use in this window, so that the
   * window that reopens it can take it back if no other client has it by then.
   */
  saveOpen() {
    // A window that is closing loses its terminals one by one, and what happens to the rest meanwhile
    // (another becomes the active one, an owner changes) is not the person's doing. The list written
    // before that is the one to come back to.
    if (this.shuttingDown) return Promise.resolve()
    const list = Array.from(this.ptys.values())
      .filter((p) => !p.closed && !p.endedByRex)
      .map((p) => ({ paneId: p.paneId, column: p.column, index: p.index, panel: p.panel, owned: p.usedHere() }))
    for (const [paneId, at] of this.unopened) list.push({ paneId, column: at.column, panel: at.panel, owned: !!at.owned })
    return this.context.workspaceState.update(KEY_OPEN, list)
  }

  /** A pane became this window's, or stopped being it: say so in the saved list, which the next reload reads. */
  ownershipChanged(pty) {
    if (this.disposed || pty.closed || this.ptys.get(pty.paneId) !== pty) return
    this.saveOpen()
  }

  /**
   * Reopen the panes this window had open, as far as they still exist in Rex. Only a window that
   * shows none yet does this (`firstTime`); a reconnect leaves the terminals and their order alone.
   */
  restorePanes(fresh, firstTime) {
    if (!this.view) return
    const live = core.panes(this.view)
    const ids = new Set(live.map((p) => p.paneId))
    let restored = 0
    if (firstTime && this.cfg('restoreTabs') !== false) {
      const saved = this.context.workspaceState.get(KEY_OPEN)
      const place = (item) => [item.panel ? 1 : 0, Number.isInteger(item.column) ? item.column : 99, Number.isInteger(item.index) ? item.index : 999]
      const inOrder = (Array.isArray(saved) ? saved : []).filter(Boolean).sort((a, b) => {
        const x = place(a)
        const y = place(b)
        return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
      })
      for (const item of inOrder) {
        if (!ids.has(item.paneId) || this.ptys.has(item.paneId)) continue
        this.openPane(item.paneId, { column: item.column, panel: item.panel, background: true, reclaim: item.owned === true })
        restored++
      }
    }
    if (fresh && !this.ptys.size && live.length) {
      const first = live.find((p) => p.inActiveTab && p.focusedInTab) || live[0]
      this.openPane(first.paneId, { view: true }) // shown and focused, but the user did not pick this pane: typing in it takes it
    } else if (restored) {
      const front = this.context.workspaceState.get(KEY_ACTIVE)
      this.creating = this.creating.then(() => {
        const pty = front && this.ptys.get(front)
        if (pty && pty.terminal && !pty.closed && !this.disposed) {
          this.arranged() // back in front because it was before the restore, not because the person turned to it now
          pty.terminal.show(true)
        }
      })
    }
    this.saveOpen() // also drops the entries whose pane was closed in Rex meanwhile
  }

  /**
   * VS Code has another active terminal: the person switched to it, or VS Code chose it because
   * the one before was closed. Remember which Rex pane it shows, to put it in front again after
   * a restore, and drop its bell mark if it is being looked at. If no client owns the pane, this
   * window takes it, since it is the one in use here and nobody else is using it. One that another
   * client owns is taken when the person put the focus on it in a window that has the focus
   * (focusMoved), typed in it, or clicked its entry.
   *
   * Not while the window is closing: VS Code then makes each remaining terminal the active one
   * in turn, and the terminal to come back to is the one that was in front before that.
   */
  onActiveTerminal() {
    const was = this.activeWas
    this.activeWas = vscode.window.activeTerminal
    // The terminal before this one has ended: VS Code chose this one, nobody turned to it. (VS Code reports the end first.)
    const fellBack = !!was && was.exitStatus !== undefined
    const paneId = this.activePane()
    if (paneId === this.asked) this.asked = null // it has arrived
    const shown = paneId ? this.pane(paneId) : null
    if (shown) this.lastInTab.set(shown.tabId, paneId)
    if (paneId && !this.disposed && !this.shuttingDown) {
      this.context.workspaceState.update(KEY_ACTIVE, paneId)
      this.ptys.get(paneId).takeFree('its terminal became the active one here')
    }
    if (!this.disposed && !this.shuttingDown) this.look(!fellBack) // also when the active terminal is not one of ours any more: the focus has left
    this.render()
  }

  /** The window has the focus again, or has lost it: the terminal in front, if one is, is being looked at and has the focus, or no longer. */
  onWindowState() {
    if (!this.disposed && !this.shuttingDown) this.look()
  }

  /**
   * A terminal's tab is known by its object (noteEditorTabs), which holds from VS Code 1.126 on. Before
   * that VS Code made every tab object anew whenever an editor group was added or removed, which a
   * split does each time, without saying that a tab opened or closed. The tabs themselves stay where
   * they are. So the terminals whose tab is no longer among the window's tabs take, name by name,
   * the terminal tabs of that name that no terminal holds, in the order they were in: by editor
   * group, then by place in it. If the numbers do not match, which tab is whose cannot be told and
   * those terminals go on without a known tab, as before their tab was first seen. If no tab of the
   * name is left at all, the terminal's tab is gone from the editor area, as when it closes
   * (noteEditorTabs): its editor group went with it, into the panel.
   */
  rebindEditorTabs() {
    const open = Array.from(this.ptys.values()).filter((p) => !p.closed && p.terminal)
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs)
    const live = new Set(tabs)
    if (this.orphanEditorTab && !live.has(this.orphanEditorTab)) this.orphanEditorTab = null
    const lost = open.filter((p) => p.editorTab && !live.has(p.editorTab))
    if (!lost.length) return
    const held = new Set(open.filter((p) => p.editorTab && live.has(p.editorTab)).map((p) => p.editorTab))
    const place = (tab) => [tab.group.viewColumn, tab.group.tabs.indexOf(tab)]
    const inOrder = (x, y) => x[0] - y[0] || x[1] - y[1]
    for (const name of new Set(lost.map((p) => p.terminal.name))) {
      const mine = lost.filter((p) => p.terminal.name === name).sort((x, y) => inOrder(place(x.editorTab), place(y.editorTab)))
      const free = tabs.filter((t) => t.input instanceof vscode.TabInputTerminal && t.label === name && !held.has(t)).sort((x, y) => inOrder(place(x), place(y)))
      const paired = free.length === mine.length
      mine.forEach((pty, i) => {
        pty.editorTab = paired ? free[i] : null
        pty.hadEditorTab = !paired && free.length === 0
      })
    }
  }

  /** Tabs were opened, closed, moved or brought to the front (`e` says which), or editor groups changed. */
  onEditorTabsChanged(e) {
    if (!e) this.rebindEditorTabs() // editor groups changed; a change to single tabs is noteEditorTabs' to read
    if (e) {
      this.noteEditorTabs(e)
      // The tab in front of a group closed: VS Code brings the one behind it forward by itself.
      if ((e.closed || []).some((tab) => !tab.group.activeTab)) this.arranged()
    }
    this.scheduleLayoutSync()
    if (!this.disposed && !this.shuttingDown) this.look()
  }

  scheduleLayoutSync() {
    if (this.disposed || this.layoutTimer) return
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null
      this.syncLayout()
    }, 250)
  }

  /**
   * Note where each pane's terminal is now: which editor group, and where in it, so that a restore
   * puts it back there after its tab was dragged or split to the side.
   *
   * A terminal whose own tab is known (noteEditorTabs) is where that tab is. For the others, VS Code does
   * not say which tab belongs to which terminal, so tabs are matched by their label, which is the
   * terminal's name. Among terminals of the same name, those whose group still holds a tab of that
   * name stay there, and the terminal in front is taken to be the one that moved.
   */
  syncLayout() {
    if (this.disposed) return
    let changed = false
    // A terminal whose own tab is known (noteEditorTabs) is where that tab is.
    const known = new Set()
    for (const pty of this.ptys.values()) {
      if (pty.closed || !pty.terminal) continue
      const tab = pty.editorTab
      if (!tab) {
        if (pty.hadEditorTab && !pty.panel) {
          pty.hadEditorTab = false // its tab closed and none took its place: the terminal was moved into the panel
          pty.panel = true
          changed = true
        }
        continue
      }
      const group = tab.group
      const index = group.tabs.indexOf(tab)
      if (index < 0) continue // closing
      known.add(tab)
      if (pty.column !== group.viewColumn && pty.index !== undefined) this.log.info(`pane ${short(pty.paneId)}: its terminal is now in editor group ${group.viewColumn}`)
      if (pty.column !== group.viewColumn || pty.index !== index || pty.panel) {
        pty.column = group.viewColumn
        pty.index = index
        pty.panel = false
        changed = true
      }
    }
    // The others are matched to the remaining terminal tabs by label, which is the terminal's name.
    const spots = new Map() // label -> [{column, index}], one per terminal tab
    for (const group of vscode.window.tabGroups.all) {
      group.tabs.forEach((tab, index) => {
        if (!(tab.input instanceof vscode.TabInputTerminal) || known.has(tab)) return
        if (!spots.has(tab.label)) spots.set(tab.label, [])
        spots.get(tab.label).push({ column: group.viewColumn, index })
      })
    }
    const front = vscode.window.activeTerminal
    const byName = new Map()
    for (const pty of this.ptys.values()) {
      if (!pty.terminal || pty.closed || pty.panel || pty.editorTab || !pty.opened) continue
      const name = pty.terminal.name
      if (!byName.has(name)) byName.set(name, [])
      byName.get(name).push(pty)
    }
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
        this.log.info(`pane ${short(pty.paneId)}: its terminal is now in editor group ${spot.column}`)
        pty.column = spot.column
        pty.index = spot.index
        changed = true
      }
    }
    if (changed) this.saveOpen()
  }

  /** After reconnecting: attach the terminals already open here again, and close those whose pane is gone. */
  reattachAll() {
    const ids = new Set(core.panes(this.view).map((p) => p.paneId))
    for (const [paneId, pty] of Array.from(this.ptys)) {
      if (!ids.has(paneId)) pty.end()
      else if (!pty.term) pty.attach()
    }
  }

  async newTab(root) {
    const link = await this.connect()
    // focus:false: a new tab made here must not switch the tab other Rex clients are looking at.
    const res = await link.call('session.new_window', { session_id: this.sessionId, focus: false, layout: { block: this.newPane(root) } })
    const paneId = res.block_ids && res.block_ids[0]
    if (!paneId) throw new Error('Rex created the tab but returned no pane for it')
    this.scheduleView()
    return paneId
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

  activePane() {
    const active = vscode.window.activeTerminal
    if (!active) return null
    for (const [paneId, pty] of this.ptys) if (pty.terminal === active) return paneId
    return null
  }

  // --- status bar ------------------------------------------------------------

  specs() {
    if (!this.enabled() || !this.folder()) return []
    if (this.status === 'ready' && this.sessionId && this.view) {
      const active = this.activePane()
      const label = this.view.label || 'Rex'
      const out = [{ text: `$(terminal) ${core.plain(label)}`, tooltip: `Rex session “${label}”\nClick for actions`, command: `${NS}.menu` }]
      for (const p of core.panes(this.view)) {
        const info = this.info.get(p.paneId) || {}
        const name = core.paneName(p, info)
        const isActive = p.paneId === active
        // The program's own report, then what its terminal did: rang the bell, reported progress.
        const badge = core.paneBadge({ state: info.state, bell: this.attention.has(p.paneId), progress: this.progress.get(p.paneId) })
        const lines = [`${name} (Rex tab ${core.paneNumber(p)})`]
        if (info.cwd) lines.push(info.cwd)
        if (STATE_TEXT[info.state]) lines.push(`${info.program || name}: ${STATE_TEXT[info.state]}`)
        for (const note of badge.notes) lines.push(`${info.program || name}: ${note}`)
        const here = this.ptys.get(p.paneId)
        if (here && here.override) lines.push(`In use from another Rex client at ${here.override.columns}x${here.override.rows}; click or type in it to use it here`)
        lines.push(here ? 'Click to show it' : 'Click to open it here')
        out.push({
          text: `${badge.prefix}${core.paneNumber(p)}:${core.plain(name)}${isActive ? '*' : ''}${badge.suffix}`,
          tooltip: lines.join('\n'),
          command: { command: `${NS}.pane.go_to`, title: 'Go to Anything…', arguments: [p.paneId] },
          color: info.state === 'blocked' ? new vscode.ThemeColor('terminal.ansiYellow') : isActive ? new vscode.ThemeColor('terminal.ansiGreen') : undefined,
        })
      }
      out.push({ text: '$(add)', tooltip: 'New Tab', command: `${NS}.client.tab.new` })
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

  /**
   * Tell VS Code what a key binding's `when` clause can ask: `rexTabs.linked`, the workspace shows
   * a Rex session, and `rexTabs.tabActive`, the window's active terminal is a Rex tab (one pane
   * of it, when it is split). With `terminalFocus` the second one says that the keys are going to Rex.
   */
  updateContext() {
    const now = { linked: this.status === 'ready' && !!this.sessionId, tabActive: !!this.activePane() }
    for (const [name, value] of Object.entries(now)) {
      if (this.contextKeys.get(name) === value) continue
      this.contextKeys.set(name, value)
      Promise.resolve(this.ui.setContext(`${NS}.${name}`, value)).catch(() => {})
    }
  }

  render() {
    if (this.disposed) return
    this.updateContext()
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
    // The words may be the Rex server's, quoting a configuration file action or a program: shown as plain text.
    this.ui.warn(`Rex: ${core.plainMessage(err && err.message ? err.message : err)}`)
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
    const picks = [{ label: '$(add) New Session', description: fresh, create: fresh }]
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

  /**
   * A new tab in the session, with one pane, shown here. In a workspace of several folders `arg`
   * may say which one it starts in: {folder: name, path or number} from a key binding, or the
   * folder itself; with neither, the person is asked (chooseRoot).
   */
  async cmdNewTab(arg) {
    try {
      if (!(await this.ensureLinked())) return
      const want = arg && typeof arg === 'object' ? (arg.root ? arg.root : arg.folder) : arg
      const root = await this.chooseRoot(typeof want === 'string' || Number.isInteger(want) || (want && typeof want === 'object') ? want : undefined)
      if (root === undefined) return
      this.openPane(await this.newTab(root), {})
    } catch (err) {
      this.report(err)
    }
  }

  /**
   * The pane a command acts on. That is the Rex pane whose terminal is VS Code's active one, but
   * VS Code makes a terminal the active one a moment after it is asked to show it. So for a short
   * while the pane that a command has just asked for stands in: two presses of "Show Next Tab" in a
   * row move two tabs, and "New Tab" followed at once by "Split Pane Right", from a key bound to
   * both or from what a configuration file action queues, splits the new tab and not the old one.
   */
  currentPane() {
    if (this.asked && Date.now() - this.askedAt < ASKED_MS && (this.ptys.has(this.asked) || this.pane(this.asked))) return this.asked
    return this.activePane()
  }

  /** Show `target`, a pane a next or previous command arrived at. */
  stepInto(target) {
    if (target) this.openPane(target.paneId, {})
  }

  /** Show the Rex tab `step` tabs after the one in front here, going round at the ends: the pane of it that this window showed last. */
  async cmdStepTab(step) {
    try {
      if (!(await this.ensureLinked())) return
      this.stepInto(core.stepTab(core.panes(this.view), this.currentPane(), step, this.lastInTab))
    } catch (err) {
      this.report(err)
    }
  }

  /** Show the pane `step` panes after the one in front here within its own tab, going round at the ends. A tab of one pane has nowhere to go. */
  async cmdStepPane(step) {
    try {
      if (!(await this.ensureLinked())) return
      this.stepInto(core.stepPane(core.panes(this.view), this.currentPane(), step))
    } catch (err) {
      this.report(err)
    }
  }

  /** Show Rex tab `number`, counted as the status bar counts them: the pane of it that this window showed last. */
  async cmdGoToTab(number) {
    try {
      if (!(await this.ensureLinked())) return
      const target = core.tabPane(core.panes(this.view), number, this.lastInTab)
      if (target) this.openPane(target.paneId, {})
      else vscode.window.setStatusBarMessage(`Rex: this session has no tab ${number === -1 ? '' : number}`.trim(), 3000)
    } catch (err) {
      this.report(err)
    }
  }

  /**
   * Split the Rex pane that is the active terminal here: a new pane on that side of it in the same
   * Rex tab, which opens as a terminal of its own. For a pane in the editor area that is in a new
   * editor group on that side of the group in front; for one in the panel, beside it there.
   */
  async cmdSplit(direction) {
    try {
      const paneId = this.currentPane()
      // The session has to be attached on the connection that is asked: while the link is down this reconnects first.
      const anchor = paneId && (await this.ensureLinked()) ? this.ptys.get(paneId) : null
      if (anchor && !this.pane(paneId)) await this.refreshView() // a pane made a moment ago, by the command before this one
      if (!anchor || !this.sessionId || !this.pane(paneId)) {
        this.ui.inform('Focus the terminal of a Rex tab first.')
        return
      }
      const link = await this.connect()
      // In the workspace folder its pane is in, when there are several. focus:false, as for a new
      // tab: it must not change what other Rex clients are looking at.
      const root = this.rootOfPane(paneId) || this.contextRoot() || undefined
      const res = await link.call('session.new_split', { session_id: this.sessionId, anchor_id: paneId, ...core.splitRequest(direction), focus: false, layout: { block: this.newPane(root) } })
      const made = res.block_ids && res.block_ids[0]
      if (!made) throw new Error('Rex made the split but returned no pane for it')
      this.scheduleView()
      await this.creating // its pane's terminal may itself be waiting to be created, and is what the new one goes beside
      if (anchor.panel) {
        this.openPane(made, { panel: true, splitOf: anchor.terminal })
        return
      }
      try {
        await vscode.commands.executeCommand(`workbench.action.newGroup${NEW_GROUP[direction]}`)
      } catch (err) {
        this.log.warn(`could not make an editor group for the new pane, which opens in the group in front: ${err && err.message ? err.message : err}`)
      }
      this.openPane(made, { panel: false })
    } catch (err) {
      this.report(err)
    }
  }

  /**
   * Run a Rex action by name, as a key bound to it in the Rex app does. `arg` is what a key binding
   * passes: the name, or {action, args}. With neither, the server's actions are offered to pick from.
   */
  async cmdRunAction(arg) {
    try {
      const given = arg && typeof arg === 'object' ? arg : {}
      let name = typeof arg === 'string' ? arg : typeof given.action === 'string' ? given.action : ''
      let args = given.args
      let origin = 'key'
      if (!name) {
        if (!(await this.ensureLinked())) return
        const pick = await this.pickAction()
        if (!pick) return
        name = pick.name
        args = undefined
        origin = 'palette'
      }
      await this.runAction(name, args, origin)
    } catch (err) {
      this.report(err)
    }
  }

  async pickAction() {
    const link = await this.connect()
    // The list of this window's own actions goes along again: a keymap request without one must not be read as "it offers none".
    const keymap = await link.call('client.keymap', { actions: core.CLIENT_ACTIONS, server_actions: 'all' })
    const picks = core.pickableActions(keymap.actions).map((a) => ({ label: core.plain(a.title), description: a.title === a.name ? '' : core.plain(a.name), detail: a.description ? core.plain(a.description) : undefined, name: a.name }))
    if (!picks.length) {
      this.ui.inform('Rex offers no actions to run: the server has none with a title, and your init.lua defines none with rex.action.')
      return null
    }
    return this.ui.pick(picks, { title: 'Run a Rex Action', placeHolder: 'Actions of the Rex server and of your init.lua', matchOnDescription: true })
  }

  /**
   * One of this window's own actions is carried out here. Any other name goes to the server, for
   * the pane that is the active terminal: an action of the configuration file (rex.action in
   * init.lua), whose names hold no dot, or one of a block type, such as the terminal's "Clear
   * Terminal". What a configuration file action asks of the client in turn is done here too, as
   * far as this window has it.
   */
  async runAction(name, args, origin) {
    const own = core.ownAction(name, args)
    if (own) return this.doOwn(own, args)
    if (core.OWN_ACTIONS.some((a) => a.name === name)) return this.badArgument(name) // one of this window's own, which the server would only disown
    if (!(await this.ensureLinked())) return
    const shown = core.plain(name.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 128))
    const active = this.currentPane()
    const paneId = active && this.pane(active) ? active : null
    const ofCreator = name.includes('.')
    if (ofCreator && !paneId) {
      this.ui.inform('Focus the terminal of a Rex tab first.')
      return
    }
    const params = { action: name, session_id: this.sessionId, origin }
    if (paneId) params.block_id = paneId
    if (!ofCreator && args !== undefined && args !== null) params.args = args // a block type's action takes none this way
    const link = await this.connect()
    let res
    try {
      res = await link.call('client.action', params, { timeoutMs: ACTION_TIMEOUT_MS })
    } catch (err) {
      if (!isGone(err)) throw err
      this.log.info(`action "${shown}": ${core.plainMessage(err.message)}`)
      // not_found is also what Rex says when the pane has just closed: look before blaming the name.
      await this.refreshView()
      if (paneId && !this.pane(paneId)) this.ui.inform('That Rex pane no longer exists.')
      else this.ui.warn(`Rex: no action named “${shown}” can be run from VS Code. The Rex server has none by that name, and Rex Tabs does not perform it itself.`)
      return
    }
    const queue = (res && res.client_actions) || []
    if (queue.length) await this.refreshView() // what the action made (a tab to go to, say) is not in the view held from before it ran
    for (const queued of queue) {
      const next = queued && typeof queued.action === 'string' ? core.ownAction(queued.action, queued.args) : null
      if (next) await this.doOwn(next, queued.args)
      else this.log.info(`action "${shown}" asked this window to perform one it does not offer`)
    }
  }

  /**
   * One of the Rex app's actions, asked for by its VS Code command. `arg` is the binding's `args`
   * as Rex's own bindings give them ({index: 2} for "Go to Tab"); the status bar passes a pane's
   * ID to "Go to Anything…", and "New Tab" also takes {folder} for a workspace of several folders.
   */
  async runOwn(name, arg) {
    try {
      const own = core.ownAction(name, arg)
      if (own) await this.doOwn(own, arg)
      else this.badArgument(name)
    } catch (err) {
      this.report(err)
    }
  }

  badArgument(name) {
    this.ui.warn(`Rex: “${core.plainMessage(name)}” was given no argument it can use. It takes one as Rex's own key bindings give it: {"index": 2} for Go to Tab, {"direction": "right"} for Split Pane.`)
  }

  /** Carry out one of the Rex app's actions that this window performs (core.ownAction). `arg` is what the caller passed with it. */
  doOwn(own, arg) {
    switch (own.does) {
      case 'newTab':
        return this.cmdNewTab(arg)
      case 'goTo':
        return this.cmdGoTo(own.paneId)
      case 'nextTab':
        return this.cmdStepTab(1)
      case 'previousTab':
        return this.cmdStepTab(-1)
      case 'nextPane':
        return this.cmdStepPane(1)
      case 'previousPane':
        return this.cmdStepPane(-1)
      case 'goToTab':
        return this.cmdGoToTab(own.number)
      case 'split':
        return this.cmdSplit(own.direction)
      case 'closePane':
        return this.cmdClosePane()
      default:
        return undefined
    }
  }

  async cmdGoTo(paneId) {
    try {
      if (!(await this.ensureLinked())) return
      let target = typeof paneId === 'string' ? paneId : null
      if (!target) {
        // New tabs first, one for each workspace folder a tab can start in; then the session's tabs, a split one as an entry for each of its panes.
        const roots = this.roots()
        const picks = roots.length > 1 ? roots.map((r) => ({ label: `$(add) New Tab in ${core.plain(r.name)}`, description: core.plain(r.path), root: r })) : [{ label: '$(add) New Tab', root: roots[0] || null }]
        const panes = core.panes(this.view)
        if (panes.length) picks.push({ label: 'Tabs of this session', kind: vscode.QuickPickItemKind.Separator })
        for (const p of panes) picks.push({ label: `${core.paneNumber(p)}: ${core.plain(this.nameOf(p.paneId))}`, description: core.plain((this.info.get(p.paneId) || {}).cwd || ''), paneId: p.paneId })
        const pick = await this.ui.pick(picks, { title: 'Rex: Go to Anything', placeHolder: 'A tab to show in this window, or a new one', matchOnDescription: true })
        if (!pick) return
        if (!pick.paneId) {
          this.openPane(await this.newTab(pick.root || undefined), {})
          return
        }
        target = pick.paneId
      }
      if (!this.pane(target)) {
        this.ui.inform('That Rex pane no longer exists.')
        this.scheduleView()
        return
      }
      this.openPane(target, {})
    } catch (err) {
      this.report(err)
    }
  }

  /** End a Rex pane for good, as opposed to closing its VS Code tab, which only detaches. */
  async cmdClosePane() {
    const paneId = this.currentPane()
    if (paneId && !(await this.ensureLinked())) return // reconnects first while the link is down, and says what is wrong if it cannot
    if (!paneId || !this.sessionId || !this.link) {
      this.ui.inform('Focus the terminal of a Rex tab first.')
      return
    }
    const name = this.nameOf(paneId)
    const yes = await vscode.window.showWarningMessage(`Close the Rex pane “${name}”?`, { modal: true, detail: 'This closes the pane in Rex and ends the program running in it. Closing only its VS Code terminal leaves it running.' }, 'Close Pane')
    if (yes !== 'Close Pane') return
    try {
      await this.link.call('block.close', { session_id: this.sessionId, block_id: paneId })
    } catch (err) {
      this.report(err)
    }
  }

  async cmdMenu() {
    const picks = [
      { label: '$(add) New Tab', run: () => this.cmdNewTab() },
      { label: '$(terminal) Go to Anything…', run: () => this.cmdGoTo() },
      { label: '$(play) Run Action…', run: () => this.cmdRunAction() },
      { label: '$(link) Link Workspace to a Rex Session…', run: () => this.cmdLink() },
      { label: '$(debug-disconnect) Unlink Workspace from Its Rex Session', description: 'the session keeps running in Rex', run: () => this.cmdUnlink() },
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
      else vscode.window.showInformationMessage('This workspace is not linked to a Rex session. Run “Rex: Link Workspace to a Rex Session…”.')
    })
  }

  /**
   * "New Terminal" with the Rex profile: always a new tab in this workspace's session, shown here.
   * Panes that already exist are opened from the status bar, never by this.
   */
  async provideProfile() {
    if (!(await this.ensureLinked())) throw new Error('This workspace is not linked to a Rex session.')
    await this.creating // let terminals of ours that are being started finish first; VS Code makes this one itself
    const paneId = await this.newTab(this.contextRoot() || undefined)
    const pty = this.makePty(paneId, true)
    pty.panel = vscode.workspace.getConfiguration('terminal.integrated').get('defaultLocation') !== 'editor' // where VS Code puts a new terminal
    pty._nameUnsent = true
    this.lastMade = pty
    this.creating = this.creating.then(async () => {
      if ((await pty.whenOpened(OPEN_WAIT_MS)) || this.ptys.get(paneId) !== pty) return
      this.log.warn(`pane ${short(paneId)}: VS Code asked for a terminal through the Rex profile and never opened it`)
      this.ptys.delete(paneId)
      pty.close()
      this.saveOpen()
      this.render()
    })
    this.saveOpen()
    return new vscode.TerminalProfile({ name: MARKER_NAME, pty, iconPath: this.icon, isTransient: true })
  }

  dispose() {
    // Conditions set for `when` clauses outlive the extension; a binding must not go on thinking a Rex pane is there.
    for (const name of CONTEXT_KEYS) Promise.resolve(this.ui.setContext(`${NS}.${name}`, false)).catch(() => {})
    this.contextKeys.clear()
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
    // Rex's own actions, under Rex's names: rexTabs.client.tab.new, rexTabs.pane.split.right and so on.
    ...core.OWN_ACTIONS.map((a) => command(a.name, (arg) => c.runOwn(a.name, arg))),
    // "Go to Tab" takes the tab's number as an argument, which VS Code's Keyboard Shortcuts editor cannot give: one command for each of the first nine.
    ...Array.from({ length: TAB_COMMANDS }, (_, i) => command(`client.tab.goto.${i + 1}`, () => c.runOwn('client.tab.goto', { index: i + 1 }))),
    command(CLEAR_ACTION, () => c.cmdRunAction(CLEAR_ACTION)),
    command('runAction', (arg) => c.cmdRunAction(arg)),
    command('menu', () => c.cmdMenu()),
    command('reconnect', () => c.cmdReconnect()),
    command('showLog', () => c.log.show()),
    vscode.window.registerTerminalProfileProvider(PROFILE_ID, { provideTerminalProfile: () => c.provideProfile() }),
    vscode.window.onDidOpenTerminal((t) => c.onTerminalOpened(t)),
    vscode.window.onDidCloseTerminal((t) => c.onTerminalClosed(t)),
    vscode.window.onDidChangeActiveTerminal(() => c.onActiveTerminal()),
    vscode.window.onDidChangeWindowState((state) => c.onWindowState(state)),
    vscode.window.tabGroups.onDidChangeTabs((e) => c.onEditorTabsChanged(e)),
    vscode.window.tabGroups.onDidChangeTabGroups(() => c.onEditorTabsChanged()),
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
