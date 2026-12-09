'use strict'
/**
 * rexlink: a zero-dependency client for a local Rex server (Unix socket, WebSocket).
 *
 *   const { connect } = require('./rexlink')
 *   const link = await connect({ socketPath, clientLabel })
 *   await link.watchSession(sessionId)
 *   const term = await link.openTerminal({ sessionId, blockId, cols, rows, own: true })
 *   term.on('data', buf => emulator.write(buf))
 *   emulator.onData(text => term.write(text))
 *
 * Wire details are in PROTOCOL-NOTES.md, verified against API revision 31.
 * Nothing here throws from an event handler: failures arrive as rejected
 * promises or as 'close' / 'error' events.
 *
 * Parts of the terminal layer follow two MIT-licensed projects: the attach and paint
 * sequence of claude-code-sessions-manager (src/rexTerminal.ts, tult98) and the call order,
 * `format` arguments and reply filter of rexattach (Clete Blackwell II). Their copyright
 * and permission notices are in THIRD-PARTY-NOTICES.md, which must ship with this file.
 */

const net = require('net')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const { StringDecoder } = require('string_decoder')

const API_REVISION = 31
const DEFAULT_TIMEOUT_MS = 10000
const CONTROL_SUBPROTOCOL = 'rex.control.v1'
const TERMINAL_SUBPROTOCOL = 'rex.data.terminal.v1'
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_WS_MESSAGE = 64 * 1024 * 1024
const KEEPALIVE_MS = 30000 // ping this often...
const KEEPALIVE_TIMEOUT_MS = 10000 // ...and give the connection up when nothing arrives this long after a ping
const MIN_SERVER_MESSAGE_BYTES = 65536 // every server accepts requests of at least this size
const WRITE_PIECE_BYTES = 256 * 1024 // typed input goes out in requests no larger than this
const CLEANUP_TIMEOUT_MS = 3000 // for the calls that give a block back
const REOPEN_DELAYS_MS = [5, 10, 20, 40, 80, 160, 320, 640] // waits between tries while the server still holds a stream just closed
const EMPTY = Buffer.alloc(0)

const OP_HELLO = 0x01
const OP_WELCOME = 0x81
const OP_REJECT = 0x82
const REJECT_REASONS = {
  1: 'ticket unknown, expired, already used, or issued to someone else',
  2: 'this client already has a connection to that data source',
  3: 'stream not available (the block may have closed)',
  4: 'connection limit reached',
  5: 'malformed or late handshake',
  6: 'server failure',
  7: 'ticket was issued for a different subprotocol',
}

const SNAPSHOT_MAGIC = Buffer.from('GHOSTSNP')
const SNAPSHOT_ENVELOPE = Buffer.from('GHOSTSNP\x01\x00', 'latin1')
const SNAPSHOT_RECORD_HEADER = 10 // tag u16le, length u32le, 4 more bytes
const SNAPSHOT_TAG_FINISH = 6
const MAX_SNAPSHOT = 256 * 1024 * 1024

const FORMAT_MAX_BYTES = 983040
const FORMAT_ARGS = {
  format: 'vt',
  max_bytes: FORMAT_MAX_BYTES,
  extra_charsets: true,
  extra_cursor: true,
  extra_hyperlink: true,
  extra_keyboard: true,
  extra_kitty_keyboard: true,
  extra_modes: true,
  extra_protection: true,
  extra_pwd: true,
  extra_scrolling_region: true,
  extra_style: true,
  extra_tabstops: true,
}
const RESET = Buffer.from('\x1bc', 'latin1')
const ALT_SCREEN_ON = /\x1b\[\?(?:47|1047|1049)h/ // how `format` says the alternate screen is showing
const APC_END = Buffer.from('\x1b\\', 'latin1')
const MAX_APC_BODY = 1024 * 1024
const MAX_PENDING_SEQUENCE = 4 * 1024 * 1024
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
const VERIFY_QUIET_MS = 150 // repaint once the stream has been quiet this long...
const VERIFY_WINDOW_MS = 3000 // ...but only this soon after the paint it corrects
const VERIFY_ROUNDS = 3
const SCREEN_REPAINT_MIN_MS = 1000 // between repaints caused by leaving the alternate screen
const HELD_MAX_BYTES = 1024 * 1024 // output that arrives during a paint is held; past this much the stream is not read...
const HELD_PAUSE_MS = 1000 // ...for this long at most: a screen that is slow to come must not hold the program
const HOME = '\x1b[H' // ends the head of `format`'s vt content
const LINE_BREAK = '\r\n' // separates its lines
const PAINT_HEAD = /^(?:\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))*$/ // escape sequences and nothing else
const PAINT_MIN_SCREEN_LINES = 200 // lines kept for the screen itself when the terminal's height is unknown or small

// Flow control toward the consumer's emulator, see OutputFlow. The reasons for the numbers are in PROTOCOL-NOTES.md, section 11.
const FLOW_HIGH_BYTES = 4 * 1024 * 1024 // stop reading the stream while more than this is unacknowledged...
const FLOW_LOW_BYTES = 1024 * 1024 // ...and read again below this
const FLOW_MARK_BYTES = 256 * 1024 // ask for an acknowledgement about this often
const FLOW_BURST_BYTES = 384 * 1024 // hand the emulator no more than this...
const FLOW_BURST_MS = 6 // ...in a time this long, so that it gets pieces it can answer between, not one block
const FLOW_GAP_MS = 250 // a held stream is let go when no acknowledgement has come for this long...
const FLOW_STALL_MS = 1000 // ...or when it has been held this long, whatever came
const FLOW_STEADY = 3 // times in a row the emulator has to catch up without a pause before the stream is held again
const FLOW_REDRAW_MIN_MS = 250 // output is dropped for at least this long before the screen is painted again
const FLOW_PROBE_MS = 1000 // while output is dropped, ask again this often
const FLOW_MARK_BASE = 2000000 // the acknowledgement queries ask about DEC private modes from this number on...
const FLOW_MARK_COUNT = 1000000 // ...this many of them, in turn: numbers no terminal defines and no program asks about
const FLOW_MAX_MARKS = 512
const FLOW_REPLY = /\x1b\[\?(\d{7});\d\$y/g
const PAUSE_CONSUMER = 1 // why a terminal's stream is not being read: pause() was called,
const PAUSE_FLOW = 2 // the emulator is behind (OutputFlow),
const PAUSE_BURST = 4 // it has been handed enough for the moment,
const PAUSE_PAINT = 8 // or too much output arrived during a paint

function makeError(message, code, extra) {
  const err = new Error(message)
  if (code !== undefined) err.code = code
  if (extra) Object.assign(err, extra)
  return err
}

/** emit() that can't throw into the caller, and that never raises an unhandled 'error'. */
function safeEmit(emitter, name, ...args) {
  if (name === 'error' && emitter.listenerCount('error') === 0) return
  try {
    emitter.emit(name, ...args)
  } catch (err) {
    if (name !== 'error' && emitter.listenerCount('error') > 0) {
      try {
        emitter.emit('error', err)
      } catch (_) {
        /* a throwing error handler is the consumer's own problem */
      }
    }
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Milliseconds on a clock that never goes backwards. */
const monotonicMs = () => process.uptime() * 1000

/** {cols, rows} if both are usable terminal dimensions, else null. */
function validSize(cols, rows) {
  cols = Math.floor(Number(cols))
  rows = Math.floor(Number(rows))
  if (!(cols >= 1) || !(rows >= 1)) return null
  return { cols: Math.min(cols, 65535), rows: Math.min(rows, 65535) }
}

// ---------------------------------------------------------------------------
// WebSocket client (RFC 6455) over a Unix socket
// ---------------------------------------------------------------------------

/**
 * Events: 'open', 'message' (Buffer payload, isBinary), 'close' ({code, reason, error, clean}).
 * 'close' is emitted exactly once, also when the upgrade fails.
 */
class WebSocketClient extends EventEmitter {
  constructor({ socketPath, path, subprotocol, timeoutMs }) {
    super()
    this.readyState = 'connecting' // connecting | open | closing | closed
    this._subprotocol = subprotocol
    this._head = EMPTY // the HTTP response, until its end is in
    this._chunks = [] // frame bytes not parsed yet
    this._buffered = 0
    this._need = 2 // parse again once this many bytes are buffered
    this._fragments = null
    this._fragmentOpcode = 0
    this._fragmentBytes = 0
    this._closeInfo = null
    this._closeTimer = null
    this._keepalive = null
    this._pongTimer = null
    this._lastInbound = 0
    this._paused = false
    this._key = crypto.randomBytes(16).toString('base64')

    this._openTimer = setTimeout(() => {
      this._fail(makeError(`timed out opening ${path} on ${socketPath}`, 'REX_TIMEOUT'))
    }, timeoutMs || DEFAULT_TIMEOUT_MS)

    const socket = (this._socket = net.connect({ path: socketPath }))
    socket.on('connect', () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        'Host: rex',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${this._key}`,
        'Sec-WebSocket-Version: 13',
      ]
      if (subprotocol) lines.push(`Sec-WebSocket-Protocol: ${subprotocol}`)
      socket.write(lines.join('\r\n') + '\r\n\r\n')
    })
    socket.on('data', (chunk) => {
      try {
        this._onData(chunk)
      } catch (err) {
        this._fail(err)
      }
    })
    socket.on('error', (err) => this._fail(err))
    socket.on('close', () => {
      if (this.readyState === 'connecting') {
        this._finish({ code: 1006, reason: '', clean: false, error: makeError('connection closed during the WebSocket upgrade', 'REX_UNREACHABLE') })
      } else {
        this._finish(this._closeInfo || { code: 1006, reason: '', clean: false })
      }
    })
  }

  _onData(chunk) {
    this._lastInbound = monotonicMs()
    if (this._pongTimer) {
      clearTimeout(this._pongTimer)
      this._pongTimer = null
    }
    if (this.readyState === 'connecting') {
      const head = (this._head = this._head.length ? Buffer.concat([this._head, chunk]) : chunk)
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) {
        if (head.length > 65536) throw makeError('oversized HTTP response to the WebSocket upgrade', 'REX_PROTOCOL')
        return
      }
      this._head = EMPTY
      chunk = head.subarray(end + 4)
      this._checkUpgrade(head.subarray(0, end).toString('latin1'), chunk)
      clearTimeout(this._openTimer)
      this.readyState = 'open'
      safeEmit(this, 'open')
      if (chunk.length === 0 || this.readyState === 'closed') return
    }
    // Chunks are only joined once the bytes the parser is waiting for have all
    // arrived, so a large frame is copied once however many chunks it came in.
    this._chunks.push(chunk)
    this._buffered += chunk.length
    if (this._buffered < this._need) return
    const buf = this._chunks.length === 1 ? chunk : Buffer.concat(this._chunks, this._buffered)
    this._chunks = []
    this._buffered = 0
    this._parseFrames(buf)
  }

  _checkUpgrade(head, body) {
    const lines = head.split('\r\n')
    const status = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] || '')
    if (!status) throw makeError(`not an HTTP response: ${JSON.stringify(lines[0] || '')}`, 'REX_PROTOCOL')
    if (status[1] !== '101') {
      const text = body.toString('utf8').slice(0, 300).trim()
      throw makeError(`WebSocket upgrade refused: ${lines[0]}${text ? ' ' + text : ''}`, 'REX_UPGRADE_REFUSED', { status: Number(status[1]) })
    }
    const headers = {}
    for (const line of lines.slice(1)) {
      const i = line.indexOf(':')
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
    }
    const accept = crypto.createHash('sha1').update(this._key + WS_GUID).digest('base64')
    if ((headers.upgrade || '').toLowerCase() !== 'websocket') throw makeError('upgrade response has no "Upgrade: websocket"', 'REX_PROTOCOL')
    if (headers['sec-websocket-accept'] !== accept) throw makeError('Sec-WebSocket-Accept does not match the key', 'REX_PROTOCOL')
    if (this._subprotocol && headers['sec-websocket-protocol'] !== this._subprotocol) {
      throw makeError(`server did not accept subprotocol ${this._subprotocol} (got ${headers['sec-websocket-protocol'] || 'none'})`, 'REX_PROTOCOL')
    }
    if (headers['sec-websocket-extensions']) throw makeError('server enabled a WebSocket extension that was not offered', 'REX_PROTOCOL')
  }

  /** Handle every whole frame in buf and keep the rest for the next chunk. */
  _parseFrames(buf) {
    let pos = 0
    let need = 2
    for (;;) {
      if (this.readyState === 'closed') return
      const avail = buf.length - pos
      if (avail < 2) break
      const b0 = buf[pos]
      const b1 = buf[pos + 1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let off = 2
      if (b0 & 0x70) return this._protocolError('reserved bits set without an extension')
      if (len === 126) {
        if (avail < 4) {
          need = 4
          break
        }
        len = buf.readUInt16BE(pos + 2)
        off = 4
      } else if (len === 127) {
        if (avail < 10) {
          need = 10
          break
        }
        const big = buf.readBigUInt64BE(pos + 2)
        if (big > BigInt(MAX_WS_MESSAGE)) return this._protocolError('frame too large', 1009)
        len = Number(big)
        off = 10
      }
      if (len > MAX_WS_MESSAGE) return this._protocolError('frame too large', 1009)
      const maskOff = pos + off
      if (masked) off += 4
      if (avail < off + len) {
        need = off + len
        break
      }
      let payload = buf.subarray(pos + off, pos + off + len)
      if (masked) {
        payload = Buffer.from(payload)
        for (let i = 0; i < len; i++) payload[i] ^= buf[maskOff + (i & 3)]
      }
      pos += off + len
      this._onFrame(fin, opcode, payload)
    }
    if (this.readyState === 'closed') return
    this._need = need
    if (pos < buf.length) {
      let rest = buf.subarray(pos)
      // Don't keep a large buffer alive for the sake of a few leftover bytes.
      if (rest.length < 4096 && buf.length > 65536) rest = Buffer.from(rest)
      this._chunks = [rest]
      this._buffered = rest.length
    }
  }

  _onFrame(fin, opcode, payload) {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) return this._protocolError('bad control frame')
      if (opcode === 0x9) {
        this._sendFrame(0xa, payload)
      } else if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        if (!this._closeInfo) this._closeInfo = { code, reason, clean: true }
        else this._closeInfo.clean = true
        if (this.readyState === 'open') {
          // Echo the close, then let the server end the connection.
          this.readyState = 'closing'
          this._sendFrame(0x8, payload.length >= 2 ? payload.subarray(0, 2) : EMPTY)
        }
        this._socket.end()
        this._armCloseTimer(1000)
      }
      return // 0xA pong (any received bytes already count as a sign of life) and unknown control opcodes
    }
    if (opcode === 0x0) {
      if (!this._fragments) return this._protocolError('continuation without a first frame')
      this._fragments.push(payload)
      this._fragmentBytes += payload.length
    } else if (opcode === 0x1 || opcode === 0x2) {
      if (this._fragments) return this._protocolError('new message inside a fragmented one')
      if (fin) return this._deliver(opcode, payload)
      this._fragments = [payload]
      this._fragmentOpcode = opcode
      this._fragmentBytes = payload.length
    } else {
      return this._protocolError(`unknown opcode ${opcode}`)
    }
    if (this._fragmentBytes > MAX_WS_MESSAGE) return this._protocolError('message too large', 1009)
    if (fin) {
      const whole = Buffer.concat(this._fragments, this._fragmentBytes)
      const op = this._fragmentOpcode
      this._fragments = null
      this._deliver(op, whole)
    }
  }

  _deliver(opcode, payload) {
    if (this.readyState !== 'open') return
    safeEmit(this, 'message', payload, opcode === 0x2)
  }

  _sendFrame(opcode, payload) {
    const socket = this._socket
    if (!socket || socket.destroyed || !socket.writable) return false
    const len = payload.length
    let header
    if (len < 126) {
      header = Buffer.allocUnsafe(6)
      header[1] = 0x80 | len
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(8)
      header[1] = 0x80 | 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.allocUnsafe(14)
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    header[0] = 0x80 | opcode
    const mask = crypto.randomBytes(4)
    mask.copy(header, header.length - 4)
    const body = Buffer.allocUnsafe(len)
    for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3]
    try {
      socket.cork()
      socket.write(header)
      socket.write(body)
      socket.uncork()
      return true
    } catch (_) {
      return false
    }
  }

  /** Send one text (string) or binary (Buffer) message. Returns false if the socket is not open. */
  send(data) {
    if (this.readyState !== 'open') return false
    return typeof data === 'string' ? this._sendFrame(0x1, Buffer.from(data, 'utf8')) : this._sendFrame(0x2, data)
  }

  ping() {
    if (this.readyState !== 'open') return false
    return this._sendFrame(0x9, EMPTY)
  }

  /**
   * Ping every intervalMs, and fail the connection (error code REX_UNRESPONSIVE)
   * when nothing at all arrives within graceMs of a ping. That is the only way
   * to notice a server that keeps its socket open but has stopped running.
   */
  startKeepalive(intervalMs, graceMs) {
    this.stopKeepalive()
    if (this.readyState !== 'open') return
    this._keepalive = setInterval(() => {
      if (this.readyState !== 'open' || this._pongTimer || this._paused) return
      const sentAt = monotonicMs()
      const due = Date.now() + graceMs
      if (!this.ping()) return
      this._pongTimer = setTimeout(() => {
        this._pongTimer = null
        // A timer that fires late means this process (or the whole machine) was
        // stopped for a while, which says nothing about the server: ping again.
        if (Date.now() - due > 1000) return
        // After a shorter stall the answer may be waiting unread: let the
        // socket be read once more before deciding.
        setImmediate(() => {
          if (this.readyState !== 'open' || this._lastInbound >= sentAt || this._paused) return
          this._fail(makeError(`the Rex server stopped answering (nothing arrived within ${graceMs} ms of a keepalive ping)`, 'REX_UNRESPONSIVE'))
        })
      }, graceMs)
      if (this._pongTimer.unref) this._pongTimer.unref()
    }, intervalMs)
    if (this._keepalive.unref) this._keepalive.unref()
  }

  stopKeepalive() {
    clearInterval(this._keepalive)
    clearTimeout(this._pongTimer)
    this._keepalive = null
    this._pongTimer = null
  }

  /**
   * Stop reading the socket until resume(): what the server sends backs up on its side. The
   * keepalive's verdict is suspended meanwhile, because nothing can arrive on a socket that is
   * not read, and silence then says nothing about the server. The server's own pings go
   * unanswered too, so this is for pauses of seconds, not minutes.
   */
  pause() {
    if (this._paused || this.readyState !== 'open') return
    this._paused = true
    clearTimeout(this._pongTimer)
    this._pongTimer = null
    this._socket.pause()
  }

  resume() {
    if (!this._paused) return
    this._paused = false
    if (this._socket && !this._socket.destroyed) this._socket.resume()
  }

  /** Start the close handshake. 'close' follows once the server answers, or after a short wait. */
  close(code, reason) {
    if (this.readyState === 'closed' || this.readyState === 'closing') return
    if (this.readyState === 'connecting') {
      this._fail(makeError('closed before the connection opened', 'REX_CLOSED'))
      return
    }
    this.readyState = 'closing'
    this.resume() // the server's answer to the close has to be read
    const text = Buffer.from(reason || '', 'utf8').subarray(0, 123)
    const payload = Buffer.allocUnsafe(2 + text.length)
    payload.writeUInt16BE(code || 1000, 0)
    text.copy(payload, 2)
    this._closeInfo = { code: code || 1000, reason: reason || '', clean: false, local: true }
    this._sendFrame(0x8, payload)
    this._armCloseTimer(2000)
  }

  _armCloseTimer(ms) {
    if (this._closeTimer) return
    this._closeTimer = setTimeout(() => {
      if (this._socket) this._socket.destroy()
    }, ms)
    if (this._closeTimer.unref) this._closeTimer.unref()
  }

  _protocolError(message, code) {
    const err = makeError(`WebSocket protocol error: ${message}`, 'REX_PROTOCOL')
    if (this.readyState === 'open') {
      const payload = Buffer.allocUnsafe(2)
      payload.writeUInt16BE(code || 1002, 0)
      this._sendFrame(0x8, payload)
    }
    this._fail(err)
  }

  _fail(err) {
    if (this.readyState === 'closed') return
    const info = this._closeInfo && this._closeInfo.clean ? this._closeInfo : { code: 1006, reason: '', clean: false, error: err }
    if (this._socket) this._socket.destroy()
    this._finish(info)
  }

  _finish(info) {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    clearTimeout(this._openTimer)
    clearTimeout(this._closeTimer)
    this.stopKeepalive()
    this._fragments = null
    this._head = EMPTY
    this._chunks = []
    this._buffered = 0
    safeEmit(this, 'close', info)
  }
}

// ---------------------------------------------------------------------------
// Terminal stream parsing
// ---------------------------------------------------------------------------

/**
 * Skips the Ghostty snapshot that opens a terminal stream, without keeping it.
 * Layout: "GHOSTSNP" 01 00, then records of (tag u16le, length u32le, 4 bytes,
 * payload); the record with tag 6 is the last.
 *
 * feed(chunk) returns -1 while the snapshot goes on, else the offset in chunk
 * where the stream proper begins; `carry` then holds any bytes from earlier
 * chunks that belong to the stream too. `kind` says what was found: 'ghostty',
 * 'unknown' (the magic with a layout this parser does not know: such a snapshot
 * ends at Rex's first message, given as `marker`), or 'none' (no snapshot).
 */
class SnapshotScanner {
  constructor(marker) {
    this.marker = marker || null
    this.kind = null
    this.bytes = 0 // length of the snapshot, once its end is found
    this.seen = 0 // stream bytes consumed so far
    this.carry = EMPTY
    this._state = 0 // 0 envelope, 1 record header, 2 record payload, 3 looking for the marker, 4 done
    this._head = Buffer.alloc(Math.max(SNAPSHOT_ENVELOPE.length, SNAPSHOT_RECORD_HEADER))
    this._headLen = 0
    this._skip = 0
    this._last = false
    this._tail = EMPTY
  }

  feed(chunk) {
    const n = chunk.length
    let i = 0
    if (this._state === 0) {
      while (i < n && this._headLen < SNAPSHOT_ENVELOPE.length && chunk[i] === SNAPSHOT_ENVELOPE[this._headLen]) {
        this._head[this._headLen++] = chunk[i++]
      }
      if (this._headLen === SNAPSHOT_ENVELOPE.length) {
        this.kind = 'ghostty'
        this._state = 1
        this._headLen = 0
      } else if (i === n) {
        this.seen += n
        return -1
      } else if (this._headLen < SNAPSHOT_MAGIC.length) {
        // Not a snapshot: what matched so far was the stream itself.
        this.kind = 'none'
        this.carry = Buffer.from(this._head.subarray(0, this._headLen - i))
        this._state = 4
        return 0
      } else {
        this.kind = 'unknown'
        this._state = 3
      }
    }
    for (;;) {
      if (this._state === 1) {
        while (i < n && this._headLen < SNAPSHOT_RECORD_HEADER) this._head[this._headLen++] = chunk[i++]
        if (this._headLen < SNAPSHOT_RECORD_HEADER) break
        this._headLen = 0
        const length = this._head.readUInt32LE(2)
        if (this.seen + i + length > MAX_SNAPSHOT) {
          this.kind = 'unknown'
          this._state = 3
          continue
        }
        this._skip = length
        this._last = this._head.readUInt16LE(0) === SNAPSHOT_TAG_FINISH
        this._state = 2
      }
      if (this._state === 2) {
        const take = Math.min(this._skip, n - i)
        i += take
        this._skip -= take
        if (this._skip > 0) break
        if (!this._last) {
          this._state = 1
          continue
        }
        this._state = 4
        this.seen += i
        this.bytes = this.seen
        return i
      }
      if (this._state === 3) return this._search(chunk, i)
      return i
    }
    this.seen += n
    return -1
  }

  _search(chunk, i) {
    const marker = this.marker
    const tail = this._tail
    if (!marker) {
      this.seen += chunk.length
      return -1
    }
    const hay = tail.length ? Buffer.concat([tail, chunk.subarray(i)]) : chunk.subarray(i)
    const at = hay.indexOf(marker)
    if (at < 0) {
      this._tail = Buffer.from(hay.subarray(Math.max(0, hay.length - (marker.length - 1))))
      this.seen += chunk.length
      return -1
    }
    this._tail = EMPTY
    this._state = 4
    let off = i
    if (at >= tail.length) off = i + at - tail.length
    else this.carry = Buffer.from(hay.subarray(at, tail.length))
    this.seen += off
    this.bytes = this.seen - this.carry.length
    return off
  }
}

/**
 * Where the snapshot at the start of buf ends: the offset just past it, -1 if
 * more bytes are needed, or -2 if buf does not start with a snapshot this
 * parser knows.
 */
function snapshotEnd(buf) {
  const scanner = new SnapshotScanner(null)
  const off = scanner.feed(buf)
  return scanner.kind === 'none' || scanner.kind === 'unknown' ? -2 : off
}

/**
 * Splits a terminal stream into program output and Rex's own messages,
 * `ESC _ rex1;<nonce>;<json> ESC \`. Any other APC sequence, including a rex1
 * one with another nonce, stays in the output untouched. Works across chunk
 * boundaries: bytes that might be the start of a Rex message are held back
 * until the next chunk decides.
 */
class RexApcParser {
  constructor(nonce, onData, onMessage) {
    this.marker = Buffer.from(`\x1b_rex1;${nonce};`, 'latin1')
    this.held = EMPTY
    this.onData = onData
    this.onMessage = onMessage
  }

  /** How many bytes at the end of buf could be the start of the marker. */
  _heldPrefix(buf, from) {
    const marker = this.marker
    const max = Math.min(marker.length - 1, buf.length - from)
    for (let n = max; n > 0; n--) {
      if (buf[buf.length - n] !== 0x1b) continue
      if (buf.compare(marker, 0, n, buf.length - n, buf.length) === 0) return n
    }
    return 0
  }

  feed(chunk) {
    const buf = this.held.length ? Buffer.concat([this.held, chunk]) : chunk
    this.held = EMPTY
    const marker = this.marker
    let pos = 0
    for (;;) {
      const start = buf.indexOf(marker, pos)
      if (start < 0) {
        const keep = this._heldPrefix(buf, pos)
        if (buf.length - keep > pos) this.onData(buf.subarray(pos, buf.length - keep))
        if (keep) this.held = Buffer.from(buf.subarray(buf.length - keep))
        return
      }
      const bodyStart = start + marker.length
      const end = buf.indexOf(APC_END, bodyStart)
      if (end < 0) {
        if (buf.length - bodyStart > MAX_APC_BODY) {
          // Never ends: not a message. Let it through rather than hold output forever.
          this.onData(buf.subarray(pos, bodyStart))
          pos = bodyStart
          continue
        }
        if (start > pos) this.onData(buf.subarray(pos, start))
        this.held = Buffer.from(buf.subarray(start))
        return
      }
      if (start > pos) this.onData(buf.subarray(pos, start))
      let msg = null
      try {
        msg = JSON.parse(buf.subarray(bodyStart, end).toString('utf8'))
      } catch (_) {
        msg = null
      }
      if (msg && typeof msg === 'object') this.onMessage(msg)
      pos = end + APC_END.length
    }
  }
}

const VT_GROUND = 0
const VT_ESC = 1
const VT_ESC_INTERMEDIATE = 2
const VT_CSI = 3
const VT_OSC = 4
const VT_STRING = 5 // DCS, APC, PM, SOS

/**
 * Follows the output handed to the emulator just closely enough to know two
 * things a repaint needs: the escape sequence or UTF-8 character the emulator
 * is in the middle of (`pending()`), and whether the program has switched to
 * the alternate screen (`alt`).
 */
class VtTracker {
  constructor() {
    this.reset(false)
  }

  reset(alt) {
    this.alt = !!alt
    this._state = VT_GROUND
    this._utf8 = 0 // continuation bytes an unfinished UTF-8 character still needs
    this._text = -1 // in the piece fed last: where its last run of plain text begins, -1 if it has none
    this._drop()
  }

  /** The bytes of the sequence or character left unfinished by the output so far. */
  pending() {
    return this._partsLen ? Buffer.concat(this._parts, this._partsLen) : EMPTY
  }

  /**
   * Where in `buf`, the piece fed last, bytes of our own can be put without changing what the
   * emulator makes of the rest: the last such offset, or -1 if the piece has none.
   *
   * Between sequences and characters is not enough. xterm.js remembers the character it drew
   * last, for a combining character or `CSI n b` (repeat) that may follow, and forgets it at any
   * control character or escape sequence. So the place is just after a control character or a
   * whole escape sequence (nothing is remembered there), or just before an ASCII character
   * (which depends on nothing before it), in the piece's last run of plain text.
   */
  safePoint(buf) {
    const from = this._text
    if (from < 0) return -1
    // That run ends at the next ESC, or with the piece, less a character the piece cuts in two.
    const esc = buf.indexOf(0x1b, from)
    const to = esc < 0 ? buf.length - this._partsLen : esc
    for (let i = to - 1; i >= from; i--) {
      if (buf[i] < 0x20) return i + 1
      if (buf[i] < 0x7f) return i
    }
    return from > 0 ? from : -1 // after a sequence that ended in this piece; what came before the piece is not known here
  }

  _drop() {
    this._parts = []
    this._partsLen = 0
    this._over = false
  }

  _keep(piece) {
    if (this._over || piece.length === 0) return
    if (this._partsLen + piece.length > MAX_PENDING_SEQUENCE) {
      // Too long to be worth replaying; a repaint in the middle of it shows its tail as text.
      this._parts = []
      this._partsLen = 0
      this._over = true
      return
    }
    this._parts.push(piece.length <= 1024 ? Buffer.from(piece) : piece)
    this._partsLen += piece.length
  }

  _end() {
    this._state = VT_GROUND
    this._drop()
  }

  /** A complete `CSI ... h` or `CSI ... l`: note the alternate screen being entered or left. */
  _mode(buf, start, end, set) {
    if (this._partsLen + end - start > 64) return
    const seq = (this._partsLen ? Buffer.concat([...this._parts, buf.subarray(start, end)]) : buf.subarray(start, end)).toString('latin1')
    const m = /^\x1b\[\?([0-9;]*)[hl]$/.exec(seq)
    if (!m) return
    for (const p of m[1].split(';')) {
      if (p === '47' || p === '1047' || p === '1049') this.alt = set
    }
  }

  feed(buf) {
    const n = buf.length
    let i = 0
    let start = 0 // where the unfinished sequence begins in buf; what came before is in _parts
    this._text = this._state === VT_GROUND ? 0 : -1
    if (this._utf8 > 0) {
      while (i < n && this._utf8 > 0 && (buf[i] & 0xc0) === 0x80) {
        i++
        this._utf8--
      }
      if (this._utf8 > 0 && i === n) return this._keep(buf)
      this._utf8 = 0
      this._drop()
    }
    while (i < n) {
      if (this._state === VT_GROUND) {
        const esc = buf.indexOf(0x1b, i)
        if (esc < 0) break
        this._state = VT_ESC
        start = esc
        i = esc + 1
        continue
      }
      const c = buf[i++]
      if (c === 0x1b) {
        // ESC ends whatever was open and starts a new sequence.
        this._drop()
        this._state = VT_ESC
        start = i - 1
      } else if (c === 0x18 || c === 0x1a) {
        this._end()
      } else if (this._state === VT_ESC) {
        if (c === 0x5b) this._state = VT_CSI
        else if (c === 0x5d) this._state = VT_OSC
        else if (c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) this._state = VT_STRING
        else if (c >= 0x20 && c <= 0x2f) this._state = VT_ESC_INTERMEDIATE
        else if (c >= 0x30 && c <= 0x7e) this._end()
      } else if (this._state === VT_ESC_INTERMEDIATE) {
        if (c >= 0x30 && c <= 0x7e) this._end()
      } else if (this._state === VT_CSI) {
        if (c >= 0x40 && c <= 0x7e) {
          if (c === 0x68 || c === 0x6c) this._mode(buf, start, i, c === 0x68)
          this._end()
        }
      } else if (this._state === VT_OSC) {
        if (c === 0x07) this._end()
      }
      // VT_STRING runs until ESC, CAN or SUB.
      if (this._state === VT_GROUND) this._text = i
    }
    if (this._state !== VT_GROUND) return this._keep(buf.subarray(start))
    // In plain text: a UTF-8 character cut off by the end of the buffer.
    let back = 1
    while (back <= 3 && back <= n && (buf[n - back] & 0xc0) === 0x80) back++
    if (back > 3 || back > n) return
    const lead = buf[n - back]
    const needs = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc2 ? 1 : 0
    if (needs > back - 1) {
      this._utf8 = needs - (back - 1)
      this._keep(buf.subarray(n - back))
    }
  }
}

/**
 * The length of the terminal reply that starts at text[at] (an ESC), or 0.
 *
 * A program's queries (cursor position, device attributes, colours, modes)
 * reach the consumer's emulator in the output, and the emulator answers them as
 * input. Rex's own terminal has answered already, so a second answer, late, is
 * read by the program as typing. Same rule as rexa's keys.rs: a reply counts
 * only when it is whole, so Alt-] and Alt-P are still typed, and `CSI 1;n R`
 * with n from 2 to 16 is taken as F3 with modifiers, not as a cursor report.
 */
function replyLength(text, at) {
  const n = text.length
  const intro = text.charCodeAt(at + 1)
  if (intro === 0x5d || intro === 0x50 || intro === 0x5f) {
    // OSC, DCS and APC replies end with ST, or BEL for OSC.
    let j = at + 2
    let c = 0
    for (; j < n; j++) {
      c = text.charCodeAt(j)
      if (c === 0x1b || c === 0x07) break
    }
    if (j >= n || j === at + 2) return 0
    if (c === 0x07) return intro === 0x5d ? j + 1 - at : 0
    return text.charCodeAt(j + 1) === 0x5c ? j + 2 - at : 0
  }
  if (intro !== 0x5b) return 0
  let j = at + 2
  let fin = 0
  for (; j < n; j++) {
    fin = text.charCodeAt(j)
    if (fin < 0x20 || fin > 0x3f) break
  }
  if (j >= n || fin < 0x40 || fin > 0x7e) return 0
  const params = text.slice(at + 2, j)
  const first = params.charCodeAt(0)
  const isPrivate = first === 0x3f || first === 0x3e || first === 0x3d // ? > =
  let reply = false
  if (fin === 0x63 || fin === 0x75) reply = isPrivate // c: device attributes; u: kitty keyboard flags
  else if (fin === 0x6e || fin === 0x74) reply = true // n: status and colour-scheme reports; t: window reports
  else if (fin === 0x79) reply = params.endsWith('$') // $y: mode report
  else if (fin === 0x52) reply = isPrivate || isCursorReport(params) // R: cursor position
  return reply ? j + 1 - at : 0
}

/**
 * Does `text`, as an emulator hands it over for input, hold anything a person typed or pasted?
 * An emulator also sends things nobody typed through the same path: its replies to a program's
 * queries (see replyLength), focus reports (CSI I, CSI O) and mouse reports. Those say nothing
 * about which client is in use.
 */
function isUserInput(text) {
  const n = text.length
  let i = 0
  while (i < n) {
    if (text.charCodeAt(i) !== 0x1b) return true
    const reply = replyLength(text, i)
    if (reply > 0) {
      i += reply
      continue
    }
    if (text.charCodeAt(i + 1) !== 0x5b) return true
    const c = text.charCodeAt(i + 2)
    if (c === 0x49 || c === 0x4f) {
      i += 3 // focus in, focus out
    } else if (c === 0x4d && i + 5 < n) {
      i += 6 // X10 mouse report: CSI M and three bytes
    } else if (c === 0x3c) {
      const m = /^\x1b\[<\d+;\d+;\d+[Mm]/.exec(text.slice(i, i + 40)) // SGR mouse report
      if (!m) return true
      i += m[0].length
    } else {
      return true
    }
  }
  return false
}

function isCursorReport(params) {
  const m = /^(\d+);(\d+)$/.exec(params)
  if (!m) return false
  const col = Number(m[2])
  return !(Number(m[1]) === 1 && col >= 2 && col <= 16)
}

// ---------------------------------------------------------------------------
// The painted screen, cut down to its newest lines
// ---------------------------------------------------------------------------

/**
 * `format`'s vt content has three parts (PROTOCOL-NOTES.md, section 5): a head of escape
 * sequences that sets modes and tab stops and ends by homing the cursor; then every line of
 * scrollback and screen, oldest first, separated by CR LF and each closing its own styles; then,
 * straight after the last line, the rest of the state (scrolling region, cursor, style...).
 * Returns the offset just past the head, or -1 if `content` does not begin that way.
 */
function paintHeadEnd(content) {
  const home = content.indexOf(HOME)
  if (home < 0 || !PAINT_HEAD.test(content.slice(0, home))) return -1
  return home + HOME.length
}

/**
 * Where the last `lines` lines of `text` begin: just past the line break before them. -1 if
 * `text` has fewer line breaks than that from offset `from` on, so that the line they would
 * begin with is not known to be whole.
 */
function lastLinesStart(text, lines, from) {
  const floor = from || 0
  let at = text.length
  for (let n = 0; n < lines; n++) {
    if (at <= floor) return -1
    at = text.lastIndexOf(LINE_BREAK, at - 1)
    if (at < floor) return -1
  }
  return at + LINE_BREAK.length
}

/**
 * The hyperlink in effect at text[at], as the sequence that opens it again, or ''. A style never
 * crosses a line break in `format`'s content, but a hyperlink does: a link that wraps is opened
 * on one line and closed on the next. Only what `text` holds before `at` can be looked at.
 */
function openLinkAt(text, at) {
  const start = at > 0 ? text.lastIndexOf('\x1b]8;', at - 1) : -1
  if (start < 0) return ''
  const end = text.indexOf('\x1b\\', start)
  if (end < 0 || end + 2 > at) return ''
  const body = text.slice(start + 4, end) // params ; URI
  return body.slice(body.indexOf(';') + 1) ? text.slice(start, end + 2) : ''
}

/** `content` (all of `format`'s vt content) without the lines before its last `lines`. */
function limitPaint(content, lines) {
  const head = paintHeadEnd(content)
  const start = head < 0 ? -1 : lastLinesStart(content, lines, head)
  if (start < 0) return content
  return content.slice(0, head) + openLinkAt(content, start) + content.slice(start)
}

// ---------------------------------------------------------------------------
// Flow control toward the consumer's emulator
// ---------------------------------------------------------------------------

/**
 * Keeps a terminal's stream from running ahead of an emulator that gives no back-pressure of
 * its own, as VS Code's does for an extension's terminal: whatever is written to it queues up
 * inside, the screen falls behind, and past 50 million characters it throws output away.
 *
 * Acknowledgement. About every `every` bytes a query is added to 'data': DECRQM for a private
 * mode that does not exist, `CSI ? n $ p`. It draws nothing and moves nothing, and it is put
 * where it changes nothing either (VtTracker.safePoint), inside a piece of output if need be;
 * output that has no such place for megabytes (one long escape string, an image) goes without.
 * The emulator answers `CSI ? n ; 0 $ y` when it has processed everything before the query, and
 * the consumer hands that answer to write() like all input, where it is taken out here. The
 * number tells these queries from a program's own and says which one was answered; an answer
 * acknowledges the queries before it as well.
 *
 * Holding. While more than `high` bytes are unacknowledged the stream is not read, so the Rex
 * server holds the program (after buffering 6-7 MiB of its own). Reading resumes below `low`,
 * or when every query has been answered. What is read is handed on in bursts of `burst` bytes
 * with `burstMs` between them: VS Code joins what it is given within 5 ms into one piece, its
 * emulator works through a piece without a break, and answers (and takes typing) only between
 * pieces.
 *
 * Two things are never taken for a backlog. A paint, however large: it has to go out whole, and
 * only what follows it is counted. And output while no query is open: the emulator has then
 * answered everything it was asked, and what is unacknowledged is only what no query could be
 * put into. While the emulator works through either it cannot answer, so a stream held meanwhile is
 * let go by the length of the hold only, not by the silence.
 *
 * Not keeping up. A program runs whatever its viewers do, so it is never held for long. A
 * hidden or minimised window draws in bursts with pauses between them. When a held stream gets
 * no acknowledgement for `gapMs`, or has been held for `stallMs`, holding stops: the stream is
 * read again and its output is dropped instead of handed on, after `notice` has been written
 * once. When the emulator has acknowledged what it was given, the screen is painted again from
 * the server's copy (refresh()), and output is handed on from that paint. From then on a new
 * backlog is dropped at once, without holding first, until the emulator has caught up
 * FLOW_STEADY times in a row with its acknowledgements coming steadily. The same goes, always,
 * for a consumer that only views the terminal (`hold` false): flow control never holds another
 * client's terminal, not even between bursts. (Apart from flow control, any stream is left
 * unread for up to a second when much output arrives during a paint: RexTerminal._pauseForPaint.)
 *
 * Nothing is held, paced or dropped before the first acknowledgement: with an emulator that
 * does not answer, output passes as it would without flow control. What has passed by then is
 * a backlog like any other once the first answer comes. A consumer that knows its emulator
 * answers (it did on an earlier stream) says so with `proven`.
 */
class OutputFlow {
  constructor(term, opts) {
    const num = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback)
    this.term = term
    this.high = num(opts.high, FLOW_HIGH_BYTES)
    this.low = Math.min(num(opts.low, FLOW_LOW_BYTES), this.high)
    this.every = num(opts.every, FLOW_MARK_BYTES)
    this.burst = num(opts.burst, FLOW_BURST_BYTES)
    this.burstMs = num(opts.burstMs, FLOW_BURST_MS)
    this.gapMs = num(opts.gapMs, FLOW_GAP_MS)
    this.stallMs = num(opts.stallMs, FLOW_STALL_MS)
    this.redrawMs = opts.redrawMs >= 0 ? opts.redrawMs : FLOW_REDRAW_MIN_MS
    this.probeMs = num(opts.probeMs, FLOW_PROBE_MS)
    this.hold = opts.hold === undefined ? true : opts.hold // a boolean, or a function asked each time
    this.notice = opts.notice ? Buffer.from(String(opts.notice), 'utf8') : null
    this.state = 'flowing' // flowing | holding | dropping
    this.written = 0 // bytes handed to the emulator so far...
    this.acked = 0 // ...and how many of them it has acknowledged
    this.marks = [] // queries not answered yet, oldest first: [mode number, `written` just after the query]
    this.sinceMark = 0
    this.nextMark = 0
    this.wantMark = false // a query is due as soon as the output has a place for one
    this.proven = !!opts.proven // the emulator has answered at least once
    this.floor = 0 // `written` after the last paint, or the last output that had no place for a query: only what follows is a backlog
    this.slow = false // it did not keep up, and has not shown since that it does
    this.steady = 0 // catch-ups in a row during which its acknowledgements came without a pause
    this.burstStart = 0 // when the burst being handed over began, and how much it holds so far
    this.burstBytes = 0
    this.holdStart = 0
    this.lastAck = 0 // when the last acknowledgement came, or the wait for one began
    this.longestGap = 0 // the longest wait for an acknowledgement since dropping began
    this.dropAt = 0 // `written` when dropping began: acknowledged that far, the emulator has caught up
    this.dropStart = 0
    this.repainting = false
    this.holdTimer = null
    this.burstTimer = null
    this.probeTimer = null
    this.redrawTimer = null
    this.stats = { peak: 0, marks: 0, acks: 0, holds: 0, stalls: 0, drops: 0, droppedBytes: 0, repaints: 0 }
  }

  /** Hand bytes to the emulator. False once the terminal is closed (a 'data' listener may close it). */
  _emit(bytes) {
    const term = this.term
    if (term.closed) return false
    this.written += bytes.length
    this.sinceMark += bytes.length
    if (this.written - this.acked > this.stats.peak) this.stats.peak = this.written - this.acked
    safeEmit(term, 'data', bytes)
    return !term.closed
  }

  /** Ask the emulator to acknowledge everything written so far. */
  _mark() {
    const n = FLOW_MARK_BASE + this.nextMark
    this.nextMark = (this.nextMark + 1) % FLOW_MARK_COUNT
    const query = Buffer.from(`\x1b[?${n}$p`, 'latin1')
    // An answer acknowledges the queries before it too, so the oldest can go when nothing answers.
    if (this.marks.length >= FLOW_MAX_MARKS) this.marks.shift()
    this.marks.push([n, this.written + query.length])
    this.stats.marks++
    const open = this._emit(query)
    this.sinceMark = 0
    this.wantMark = false
    return open
  }

  /** Program output, in stream order; the terminal's tracker has seen it already. */
  output(bytes) {
    if (this.state === 'dropping') {
      this.stats.droppedBytes += bytes.length
      return
    }
    // A query that is due goes into the piece, at the last place where it changes nothing. A piece without such a place leaves it to the next.
    const at = this.wantMark || this.sinceMark + bytes.length >= this.every ? this.term._tracker.safePoint(bytes) : -1
    if (at > 0 || (at === 0 && this.sinceMark > 0)) {
      if ((at > 0 && !this._emit(bytes.subarray(0, at))) || !this._mark()) return
      if (at < bytes.length && !this._emit(bytes.subarray(at))) return
    } else if (!this._emit(bytes)) return
    if (this._backlog() > this.high) this._pressure()
    else this._pace(bytes.length)
  }

  /** What the emulator has been given and has not acknowledged, less what is no backlog (see `floor`). */
  _backlog() {
    return this.written - Math.max(this.acked, this.floor)
  }

  /**
   * After `burst` bytes within `burstMs`, read no more until that time is up. Not for a consumer that may not
   * hold the program at all, and not for an emulator that has not answered yet: it may never do so.
   */
  _pace(length) {
    if (this.burstTimer || !this.proven || !this._mayHold()) return
    const now = monotonicMs()
    if (now - this.burstStart >= this.burstMs) {
      this.burstStart = now
      this.burstBytes = 0
    }
    this.burstBytes += length
    if (this.burstBytes < this.burst) return
    this.term._pause(PAUSE_BURST)
    this.burstTimer = setTimeout(() => {
      this.burstTimer = null
      // The pause ends this burst, whatever the clock says. A timer can fire a fraction of a millisecond early;
      // the next output would then count as part of the burst just paused for, and two bursts would arrive as one.
      this.burstStart = -Infinity
      this.term._unpause(PAUSE_BURST)
    }, Math.max(1, Math.ceil(this.burstStart + this.burstMs - now)))
    if (this.burstTimer.unref) this.burstTimer.unref()
  }

  /**
   * A paint is ready. False if it must not go out: the emulator is still working through what it
   * was given, and is painted once it has caught up. A paint that comes after that ends the dropping.
   */
  beforePaint() {
    if (this.state !== 'dropping') return true
    if (this.acked < this.dropAt) return false
    this._clearTimers()
    this.state = 'flowing'
    this.repainting = false
    this.stats.repaints++
    safeEmit(this.term, 'flow', { state: 'flowing' })
    return !this.term.closed
  }

  /**
   * The painted screen. It ends between sequences, so it is always followed by a query. A paint is no
   * backlog, however large: it cannot be handed over in part, and holding or dropping on its account
   * would only bring another paint as large. What counts from here on is what follows it.
   */
  paint(bytes) {
    if (!this._emit(bytes) || !this._mark()) return
    this.floor = this.written
  }

  _mayHold() {
    try {
      return typeof this.hold === 'function' ? !!this.hold() : !!this.hold
    } catch (_) {
      return true
    }
  }

  /** The backlog is over `high`. */
  _pressure() {
    if (!this.proven || this.state !== 'flowing') return
    if (!this.marks.length) {
      // Every query has been answered: what is unacknowledged is output that had no place for one (a
      // long escape string, say). That says nothing about the emulator, and like a paint it is no
      // backlog: counting starts again here, and a query is asked as soon as there is a place.
      this.floor = this.written
      this.wantMark = true
      return
    }
    if (this.slow) return this._drop('slow')
    if (!this._mayHold()) return this._drop('viewer')
    this.state = 'holding'
    this.stats.holds++
    this.holdStart = this.lastAck = monotonicMs()
    this.term._pause(PAUSE_FLOW)
    this._armHold()
  }

  /**
   * How long a held stream goes without an acknowledgement before it is let go. None can come while the
   * emulator works through a paint (or output that had no place for a query): then only the length of
   * the hold counts.
   */
  _gap() {
    return this.acked < this.floor ? this.stallMs : this.gapMs
  }

  /** While held: wake when an acknowledgement is overdue, or the hold has lasted as long as one may. */
  _armHold() {
    clearTimeout(this.holdTimer)
    const now = monotonicMs()
    const wait = Math.max(1, Math.min(this.lastAck + this._gap(), this.holdStart + this.stallMs) - now)
    const due = now + wait
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null
      if (this.state !== 'holding' || this.term.closed) return
      // A timer that fires late means this process was busy, which says nothing about the
      // emulator; and its answer may be waiting to be read. Let input be handled once, then judge.
      if (monotonicMs() - due > this.gapMs / 4) return this._armHoldAfter(this.gapMs / 4)
      setImmediate(() => {
        if (this.state !== 'holding' || this.term.closed) return
        const t = monotonicMs()
        if (t - this.lastAck >= this._gap() || t - this.holdStart >= this.stallMs) this._stalled()
        else this._armHold()
      })
    }, wait)
    if (this.holdTimer.unref) this.holdTimer.unref()
  }

  _armHoldAfter(ms) {
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null
      if (this.state === 'holding' && !this.term.closed) this._armHold()
    }, ms)
    if (this.holdTimer.unref) this.holdTimer.unref()
  }

  _stalled() {
    this.slow = true
    this.steady = 0
    this.stats.stalls++
    this.term._unpause(PAUSE_FLOW)
    this._drop('stalled')
  }

  /** Stop handing output on until the emulator has caught up and has been painted again. */
  _drop(why) {
    this.state = 'dropping'
    this.stats.drops++
    this.repainting = false
    this.dropStart = this.lastAck = monotonicMs()
    this.longestGap = 0
    this.dropAt = Infinity // known once the query below has been written
    // Both may land inside an escape sequence the output stopped in. That does not matter: an ESC
    // ends any sequence, so the query is still read, and a repaint follows.
    if (this.notice && !this._emit(this.notice)) return
    if (!this._mark()) return
    this.dropAt = this.written
    this.probeTimer = setInterval(() => this._probe(), this.probeMs)
    if (this.probeTimer.unref) this.probeTimer.unref()
    safeEmit(this.term, 'flow', { state: 'dropping', why })
    if (this.acked >= this.dropAt && this.state === 'dropping') this._repaint() // answered while it was being written
  }

  /** While dropping: ask again in case an answer went missing, and try again a repaint that failed. */
  _probe() {
    if (this.state !== 'dropping' || this.term.closed) return this._clearTimers()
    if (this.acked < this.dropAt) this._mark()
    else this._repaint()
  }

  /** The emulator has caught up: paint its screen again from the server's copy. */
  _repaint() {
    if (this.repainting || this.redrawTimer || this.state !== 'dropping' || this.term.closed) return
    const wait = this.dropStart + this.redrawMs - monotonicMs()
    if (wait > 0) {
      this.redrawTimer = setTimeout(() => {
        this.redrawTimer = null
        this._repaint()
      }, wait)
      if (this.redrawTimer.unref) this.redrawTimer.unref()
      return
    }
    this.repainting = true
    const again = () => {
      this.repainting = false // if that paint did not go out, the next probe asks for another
    }
    this.term.refresh().then(again, again)
  }

  /**
   * Input from the emulator: the answers to our queries are taken out and acted on, the rest is
   * returned. Only answers to queries that are still open are taken.
   */
  input(text) {
    if (!this.marks.length || text.indexOf('$y') < 0) return text
    let newest = -1
    const rest = text.replace(FLOW_REPLY, (whole, digits) => {
      const n = Number(digits)
      const i = this.marks.findIndex((m) => m[0] === n)
      if (i < 0) return whole
      if (i > newest) newest = i
      return ''
    })
    if (newest >= 0) this._acknowledged(newest)
    return rest
  }

  _acknowledged(index) {
    const now = monotonicMs()
    const caughtUpBefore = this.acked >= this.dropAt
    const first = !this.proven
    this.acked = this.marks[index][1]
    this.marks.splice(0, index + 1)
    this.stats.acks++
    this.proven = true
    if (this.state === 'holding') {
      this.lastAck = now
      // Held on only while a query is open. With none there is nothing to wait for: what is left is output that had no place for one.
      if (this.marks.length && this.written - this.acked >= this.low) return this._armHold()
      clearTimeout(this.holdTimer)
      this.holdTimer = null
      this.state = 'flowing'
      this.term._unpause(PAUSE_FLOW)
    } else if (this.state === 'dropping' && !caughtUpBefore) {
      if (now - this.lastAck > this.longestGap) this.longestGap = now - this.lastAck
      this.lastAck = now
      if (this.acked < this.dropAt) return
      // Caught up. An emulator whose answers came one after the other, FLOW_STEADY times in a row, keeps up again.
      this.steady = this.longestGap < this.gapMs / 2 ? this.steady + 1 : 0
      if (this.steady >= FLOW_STEADY) this.slow = false
      this._repaint()
    } else if (first && this._backlog() > this.high) {
      this._pressure() // what passed before the emulator was known to answer is a backlog like any other
    }
  }

  _clearTimers() {
    clearTimeout(this.holdTimer)
    clearInterval(this.probeTimer)
    clearTimeout(this.redrawTimer)
    this.holdTimer = this.probeTimer = this.redrawTimer = null
  }

  stop() {
    this._clearTimers()
    clearTimeout(this.burstTimer)
    this.burstTimer = null
    this.marks = []
  }

  /** For logs and tests. */
  report() {
    return { state: this.state, proven: this.proven, slow: this.slow, written: this.written, unacked: this.written - this.acked, open: this.marks.length, high: this.high, low: this.low, every: this.every, ...this.stats }
  }
}

// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------

/**
 * One terminal block's output stream plus its input path.
 * Events: 'data' (Buffer), 'message' (object), 'snapshot' (info), 'close' (info), 'error' (Error).
 *
 * No event fires before openTerminal() has returned the terminal, so listeners
 * attached right after the await miss nothing. The last `resize`, `theme` and
 * `child_exited` messages are also kept in `size`, `theme` and `exit`.
 *
 * 'snapshot' ({reason, bytes, cols, rows}) comes just before a 'data' that
 * starts with a full reset (ESC c) and redraws screen and scrollback. reason:
 * 'open' (first paint), 'verify' (output arrived during a paint, repainted once
 * the stream went quiet), 'screen' (the program left the alternate screen the
 * terminal was first painted on), 'refresh' (refresh() was called).
 *
 * 'close' ({reason, code?, wsReason?, exitCode?, error?}); reason is 'disposed',
 * 'block_closed', 'stream_ended', 'server_closed', 'connection_lost' (also when
 * the stream stops answering pings), 'link_closed' or 'error'.
 *
 * `historyLines` (also an openTerminal option; may be set at any time) limits a paint to the
 * screen and that many lines of scrollback, for an emulator that keeps no more. Unset: all of it.
 *
 * With flow control (openTerminal's `flow`, or setFlow()) 'data' also carries queries that the
 * emulator answers through write(), and 'flow' ({state: 'dropping', why} | {state: 'flowing'})
 * says when output is being dropped for an emulator that is not keeping up, and when its
 * screen has been painted again. See OutputFlow. `flow` reports how it stands.
 */
class RexTerminal extends EventEmitter {
  constructor(link, opts) {
    super()
    const size = validSize(opts.cols, opts.rows)
    this.link = link
    this.sessionId = opts.sessionId
    this.blockId = opts.blockId
    this.own = !!opts.own
    this.cols = size ? size.cols : undefined
    this.rows = size ? size.rows : undefined
    this.closed = false
    this.exit = null // {exit_code} once the program exited
    this.size = null // last `resize` message from the stream
    this.theme = null // last `theme` message from the stream
    this.historyLines = opts.historyLines // scrollback lines a paint may carry; undefined for all
    this.lastPaint = null // {reason, bytes} of the last paint that went out
    this.nonce = null
    this.streamBytes = 0
    this.snapshotBytes = 0
    this._key = `${opts.sessionId} ${opts.blockId}`
    this._ws = null
    this._phase = 'handshake' // handshake | opening | painting | live
    this._prestart = null // stream messages that arrived before openTerminal() returned
    this._pendingClose = null
    this._scanner = null // skips the binary snapshot; null once it is over
    this._snapshotSkipped = new Promise((resolve) => (this._snapshotResolve = resolve))
    this._parser = null
    this._tracker = new VtTracker()
    this._primaryMissing = false // the last paint showed the alternate screen only
    this._skipOutput = false
    this._held = []
    this._heldBytes = 0
    this._heldPaused = false // the stream was paused once for this paint already
    this._heldTimer = null
    this._paused = 0 // PAUSE_* bits: why the stream is not being read
    this._flow = opts.flow ? new OutputFlow(this, opts.flow === true ? {} : opts.flow) : null
    this._painting = null
    this._verifyTimer = null
    this._verifyUntil = 0
    this._verifyRounds = 0
    this._screenTimer = null
    this._lastScreenPaint = 0
    this._decoder = new StringDecoder('utf8')
    this._inPaste = false
    this._pasteTail = ''
    this._writeQueue = ''
    this._writing = false
    this._writeOverhead = 0
    this._resizePending = null
    this._resizing = false
    this._resizeDone = null
    this._disposed = false // closed by dispose(): the consumer is done with this terminal
  }

  _blockCall(method, args, opts) {
    return this.link.call('block.method', { session_id: this.sessionId, block_id: this.blockId, method, args: args || {} }, opts)
  }

  async _open(timeoutMs) {
    const link = this.link
    await link.watchSession(this.sessionId)
    // A stream this link just closed on the same block has to be gone, and its disown answered.
    const releasing = link._releasing.get(this._key)
    if (releasing) await releasing
    let before = null
    let took = false
    try {
      if (this.own) {
        // Remembered so that a failed open can put the block back as it was.
        before = await this._blockCall('size', {}, { timeoutMs: CLEANUP_TIMEOUT_MS }).catch(() => null)
        await link.call('session.own_block', { session_id: this.sessionId, block_ids: [this.blockId], mode: 'take' })
        took = true
        if (this.cols) await this._blockCall('resize', { columns: this.cols, rows: this.rows })
      } else if (this.cols) {
        // A viewer's size: applied at once if nobody owns the terminal, otherwise only remembered.
        // Sent before the stream opens so that the stream's first size message already reflects it.
        await this._blockCall('resize', { columns: this.cols, rows: this.rows }).catch(() => {})
      }
      for (let attempt = 0; ; attempt++) {
        const res = await link.call('data.connect', {
          session_id: this.sessionId,
          block_id: this.blockId,
          data_ref_id: 'terminal',
          subprotocol: TERMINAL_SUBPROTOCOL,
        })
        const ticket = Buffer.from(String(res.ticket || ''), 'base64url')
        if (ticket.length !== 16) throw makeError('data.connect returned a ticket that is not 16 bytes', 'REX_PROTOCOL')
        try {
          await this._handshake(Buffer.concat([Buffer.from([OP_HELLO]), ticket]), timeoutMs)
          return
        } catch (err) {
          // Reason 2 here means the server has not yet let go of a stream this
          // link closed a moment ago (openTerminal refuses real duplicates itself).
          if (err.rejectReason !== 2 || attempt >= REOPEN_DELAYS_MS.length || link.closed) throw err
          await delay(REOPEN_DELAYS_MS[attempt])
        }
      }
    } catch (err) {
      this.closed = true
      if (took) await this._undoOwn(before)
      throw err
    }
  }

  /** After a failed open: put the size back and give the block up, as far as the server allows. */
  async _undoOwn(before) {
    const link = this.link
    if (link.closed) return
    const opts = { timeoutMs: CLEANUP_TIMEOUT_MS }
    try {
      const was = before && validSize(before.columns, before.rows)
      if (was && this.cols && (was.cols !== this.cols || was.rows !== this.rows)) {
        await this._blockCall('resize', { columns: was.cols, rows: was.rows }, opts)
      }
      if (!before || before.owner !== link.clientId) {
        await link.call('session.disown_block', { session_id: this.sessionId, block_ids: [this.blockId] }, opts)
      }
    } catch (_) {
      /* best effort: the block may be gone */
    }
  }

  _handshake(hello, timeoutMs) {
    return new Promise((resolve, reject) => {
      let state = 'waiting' // waiting | welcomed | failed
      const ws = new WebSocketClient({
        socketPath: this.link.socketPath,
        path: '/api/data',
        subprotocol: TERMINAL_SUBPROTOCOL,
        timeoutMs,
      })
      const timer = setTimeout(() => {
        fail(makeError('timed out waiting for the data stream WELCOME', 'REX_TIMEOUT'))
      }, timeoutMs)
      const fail = (err) => {
        if (state !== 'waiting') return
        state = 'failed'
        clearTimeout(timer)
        ws.close(1000)
        reject(err)
      }
      ws.on('open', () => ws.send(hello))
      ws.on('message', (payload, isBinary) => {
        if (state === 'failed' || this.closed || !isBinary) return
        if (state === 'welcomed') {
          if (this._prestart) this._prestart.push(payload)
          else this._onStream(payload)
          return
        }
        if (payload[0] === OP_REJECT) {
          const reason = payload[1]
          return fail(makeError(`data stream rejected: ${REJECT_REASONS[reason] || 'reason ' + reason}`, 'REX_DATA_REJECTED', { rejectReason: reason }))
        }
        if (payload[0] !== OP_WELCOME || payload.length < 32) {
          return fail(makeError('data stream answered with something other than a WELCOME', 'REX_PROTOCOL'))
        }
        this.nonce = payload.readBigUInt64LE(24).toString()
        this._parser = new RexApcParser(
          this.nonce,
          (bytes) => this._onOutput(bytes),
          (msg) => this._onRexMessage(msg),
        )
        this._scanner = new SnapshotScanner(this._parser.marker)
        this._ws = ws
        // Frames that share a socket read with the WELCOME are parsed before the
        // caller of openTerminal() can attach a listener: keep them for _start().
        this._prestart = []
        this._phase = 'opening'
        state = 'welcomed'
        clearTimeout(timer)
        ws.startKeepalive(this.link.keepaliveMs, this.link.keepaliveTimeoutMs)
        resolve()
      })
      ws.on('close', (info) => {
        if (state === 'waiting') {
          state = 'failed'
          clearTimeout(timer)
          reject(info.error || makeError(`data stream closed during the handshake (${info.code} ${info.reason})`, 'REX_CLOSED', { wsCode: info.code }))
        } else if (state === 'welcomed') {
          if (this._prestart) this._pendingClose = info
          else this._onWsClose(info)
        }
      })
    })
  }

  /** Called once openTerminal() has returned: process what the stream sent in the meantime. */
  _start() {
    const queued = this._prestart
    this._prestart = null
    if (!queued) return
    for (const payload of queued) {
      if (this.closed) return
      this._onStream(payload)
    }
    const info = this._pendingClose
    this._pendingClose = null
    if (info && !this.closed) this._onWsClose(info)
  }

  _onStream(chunk) {
    this.streamBytes += chunk.length
    const scanner = this._scanner
    if (!scanner) return this._parser.feed(chunk)
    if (this._phase === 'opening') {
      // The stream has begun, so the server has taken its snapshot: a screen
      // read from now on is not older than the output that follows the snapshot.
      this._paint('open')
      // Output already received (the rest of this socket read) is older than
      // that screen and part of it: keep Rex's messages, skip the output.
      this._skipOutput = true
      process.nextTick(() => {
        this._skipOutput = false
      })
    }
    const off = scanner.feed(chunk)
    if (off < 0) {
      if (scanner.seen > MAX_SNAPSHOT) this._close({ reason: 'error', error: makeError('snapshot exceeds 256 MiB', 'REX_PROTOCOL') }, 1000)
      return
    }
    this._scanner = null
    this.snapshotBytes = scanner.bytes
    this._snapshotResolve()
    if (scanner.carry.length) this._parser.feed(scanner.carry)
    if (off < chunk.length && !this.closed) this._parser.feed(off ? chunk.subarray(off) : chunk)
  }

  /** Program output, Rex messages already removed. */
  _onOutput(bytes) {
    if (this.closed || this._skipOutput) return
    if (this._phase !== 'live') {
      // A paint is in flight: hold output until the painted screen has gone out.
      this._held.push(bytes)
      this._heldBytes += bytes.length
      if (this._heldBytes > HELD_MAX_BYTES && !this._heldPaused) this._pauseForPaint()
      return
    }
    this._emitOutput(bytes)
    if (this.closed) return
    if (this._verifyTimer) this._armVerify()
    this._checkScreen()
  }

  _emitOutput(bytes) {
    this._tracker.feed(bytes)
    if (this._flow) this._flow.output(bytes)
    else safeEmit(this, 'data', bytes)
  }

  /**
   * Enough output is held for the paint in flight: stop reading until it is out, so that the
   * server holds the program instead of this process holding its output. Once per paint, and
   * not for long: after HELD_PAUSE_MS the stream is read again whatever the paint is doing.
   */
  _pauseForPaint() {
    this._heldPaused = true
    this._pause(PAUSE_PAINT)
    this._heldTimer = setTimeout(() => {
      this._heldTimer = null
      this._unpause(PAUSE_PAINT)
    }, HELD_PAUSE_MS)
    if (this._heldTimer.unref) this._heldTimer.unref()
  }

  _pause(why) {
    if (this.closed) return
    const was = this._paused
    this._paused |= why
    if (!was && this._ws) this._ws.pause()
  }

  _unpause(why) {
    if (!(this._paused & why)) return
    this._paused &= ~why
    if (!this._paused && this._ws) this._ws.resume()
  }

  /**
   * Stop reading the stream until resume(). The Rex server then keeps what the program prints
   * (6-7 MiB of it) and after that holds the program: nothing is lost and the stream stays open.
   * Rex's own messages wait too. The stream's keepalive is suspended meanwhile.
   */
  pause() {
    this._pause(PAUSE_CONSUMER)
  }

  resume() {
    this._unpause(PAUSE_CONSUMER)
  }

  /** Is the stream not being read: because of pause(), or by rexlink itself for a moment? */
  get paused() {
    return this._paused !== 0
  }

  /**
   * Turn on flow control toward the consumer's emulator, as openTerminal's `flow` does. To be
   * called before the terminal's first event, that is straight after openTerminal() returns.
   * opts: high, low, every, burst (bytes), burstMs, gapMs, stallMs, hold (false or a function
   * returning false: never hold the program, only drop), notice (text written once when output
   * starts being dropped), proven (true: this emulator is known to answer the queries, so output
   * is held or dropped from the start instead of from its first answer on. Only for an emulator
   * that has answered before: one that does not would be shown nothing after its first backlog).
   */
  setFlow(opts) {
    if (!this._flow && !this.closed) this._flow = new OutputFlow(this, opts || {})
  }

  /** How flow control stands ({state, unacked, peak, holds, stalls, drops, ...}); null without it. */
  get flow() {
    return this._flow ? this._flow.report() : null
  }

  _onRexMessage(msg) {
    if (this.closed) return
    if (msg.type === 'resize') this.size = { cols: msg.cols, rows: msg.rows, owner: msg.owner === undefined ? null : msg.owner }
    else if (msg.type === 'theme') this.theme = msg
    else if (msg.type === 'child_exited') this.exit = { exit_code: msg.exit_code }
    safeEmit(this, 'message', msg)
  }

  /**
   * The terminal's screen, scrollback and modes as escape sequences. With `historyLines` set,
   * no more scrollback than that: `format` cannot be asked for less than everything, but what
   * does not fit its first reply is fetched in parts, and then only the end is fetched.
   */
  async _readScreen() {
    const first = await this._blockCall('format', FORMAT_ARGS)
    let content = typeof first.content === 'string' ? first.content : ''
    const more = first.id !== undefined && first.eof !== true
    const keep = this._linesToKeep()
    if (more && keep > 0) {
      const cut = await this._readEndOfScreen(first, content, keep)
      if (cut !== null) return cut
    }
    if (more) {
      let offset = Buffer.byteLength(content, 'utf8')
      for (;;) {
        const part = await this._blockCall('blob_read', { id: first.id, offset, max_bytes: FORMAT_MAX_BYTES })
        const data = typeof part.data === 'string' ? part.data : ''
        content += data
        if (part.eof !== false || data.length === 0) break
        offset += Buffer.byteLength(data, 'utf8')
      }
    }
    return keep > 0 ? limitPaint(content, keep) : content
  }

  /**
   * How many lines a paint keeps, counted from the end: the scrollback asked for and the screen.
   * The screen is allowed twice the height this client knows of, and PAINT_MIN_SCREEN_LINES at
   * least, because the terminal may be taller by now (another client sizes it) and a paint with
   * fewer lines than the screen has would draw them in the wrong rows. 0 means all of it.
   */
  _linesToKeep() {
    const history = Number(this.historyLines)
    if (this.historyLines === undefined || this.historyLines === null || !(history >= 0) || history === Infinity) return 0
    const rows = Math.max((this.size && this.size.rows) || 0, this.rows || 0)
    return Math.floor(history) + Math.max(rows * 2, PAINT_MIN_SCREEN_LINES)
  }

  /**
   * A paint made of the head of `format`'s content (it is in the first reply) and the last
   * `keep` lines with the state after them, read from near the end of the result. Resolves null
   * when that cannot be done or would not save anything; the caller then reads the whole result.
   */
  async _readEndOfScreen(first, head, keep) {
    const total = first.total
    const headEnd = paintHeadEnd(head)
    const headBytes = Buffer.byteLength(head, 'utf8')
    if (headEnd < 0 || !(total > headBytes)) return null
    // How long lines are in the first reply says how far from the end `keep` lines begin.
    let breaks = 0
    for (let i = head.indexOf(LINE_BREAK, headEnd); i >= 0; i = head.indexOf(LINE_BREAK, i + 2)) breaks++
    let want = Math.ceil(keep * (breaks > 0 ? headBytes / breaks : 256) * 1.5) + 4096
    for (;;) {
      if (want >= total - headBytes) return null
      const tail = await this._readEnd(first.id, total, want)
      if (tail === null) return null
      const start = lastLinesStart(tail, keep)
      if (start >= 0) return head.slice(0, headEnd) + openLinkAt(tail, start) + tail.slice(start)
      want *= 4 // longer lines there than at the start
    }
  }

  /**
   * The last `want` bytes or so of a `format` result, as text that may begin anywhere in a line.
   * Resolves null if it cannot be read reliably.
   */
  async _readEnd(id, total, want) {
    // blob_read cuts at the byte it is asked for and gives U+FFFD for each byte of a character
    // it cut into. For a part that reaches the end that is harmless (the first, partial line is
    // not used). For one that does not, the bytes it stands for are then not known, nor where
    // the next part begins: start a byte later instead, which gets past any one character.
    for (let nudge = 0; nudge < 4; nudge++) {
      let offset = total - want + nudge
      let text = ''
      for (;;) {
        const part = await this._blockCall('blob_read', { id, offset, max_bytes: FORMAT_MAX_BYTES })
        const data = typeof part.data === 'string' ? part.data : ''
        if (part.total !== total) return null
        if (part.eof !== false) return text + data
        if (data.length === 0) return null
        if (text === '' && data.charCodeAt(0) === 0xfffd) break
        text += data
        offset += Buffer.byteLength(data, 'utf8')
      }
    }
    return null
  }

  /**
   * Paint the screen from the server's copy of the terminal: emit 'snapshot',
   * then 'data' with a full reset (ESC c) followed by `format`'s escape sequences.
   *
   * Nothing ties the `format` reply to a position in the stream. Output that
   * arrives after the request went out is held and replayed after the paint,
   * so none is ever lost; but the painted screen may already contain the first
   * of it, which is then drawn twice. To put that right the screen is painted
   * again once the stream has been quiet for a moment, if that happens soon
   * after. A stream that never pauses keeps the few duplicated bytes instead
   * of being reset over and over.
   */
  _paint(why) {
    if (this._painting) return this._painting
    this._phase = 'painting'
    clearTimeout(this._verifyTimer)
    this._verifyTimer = null
    const done = () => {
      this._painting = null
      this._checkScreen()
    }
    this._painting = this._paintNow(why).then(done, done)
    return this._painting
  }

  async _paintNow(why) {
    let content = null
    let failure = null
    try {
      content = await this._readScreen()
    } catch (err) {
      failure = err
    }
    if (why === 'open') await this._snapshotSkipped
    if (this.closed) return
    const held = this._held
    this._held = []
    this._heldBytes = 0
    this._heldPaused = false
    clearTimeout(this._heldTimer)
    this._heldTimer = null
    this._unpause(PAUSE_PAINT)
    if (failure) {
      if (why === 'open') safeEmit(this, 'snapshot', { reason: why, bytes: 0, failed: true })
      if (this.closed) return
      safeEmit(this, 'error', makeError(`could not read the terminal's screen: ${failure.message}`, failure.code))
    } else {
      const paint = Buffer.allocUnsafe(RESET.length + Buffer.byteLength(content, 'utf8'))
      RESET.copy(paint)
      paint.write(content, RESET.length, 'utf8')
      // The reset also throws away the emulator's half-read escape sequence,
      // if the output so far ended inside one.
      const unfinished = this._tracker.pending()
      const flow = this._flow
      // Not while output is being dropped for an emulator that is behind: it is painted when it has caught up.
      if (!flow || flow.beforePaint()) {
        if (this.closed) return
        this.lastPaint = { reason: why, bytes: paint.length }
        safeEmit(this, 'snapshot', { reason: why, bytes: paint.length, cols: this.size && this.size.cols, rows: this.size && this.size.rows })
        if (this.closed) return
        if (flow) flow.paint(paint)
        else safeEmit(this, 'data', paint)
      }
      if (this.closed) return
      this._tracker.reset(ALT_SCREEN_ON.test(content))
      this._primaryMissing = this._tracker.alt
      if (unfinished.length) this._emitOutput(unfinished)
    }
    let replayed = 0
    for (const bytes of held) {
      if (this.closed) return
      replayed += bytes.length
      this._emitOutput(bytes)
    }
    if (this.closed) return
    this._phase = 'live'
    if (replayed > 0 && !failure) {
      if (why !== 'verify') {
        this._verifyRounds = VERIFY_ROUNDS
        this._verifyUntil = Date.now() + VERIFY_WINDOW_MS
      }
      this._armVerify()
    }
  }

  /** (Re)start the wait for a quiet stream; gives up once the window after the paint has passed. */
  _armVerify() {
    clearTimeout(this._verifyTimer)
    this._verifyTimer = null
    if (this._verifyRounds <= 0 || Date.now() + VERIFY_QUIET_MS > this._verifyUntil) return
    this._verifyTimer = setTimeout(() => {
      this._verifyTimer = null
      if (this.closed || this._phase !== 'live') return
      if (this._paused) return this._armVerify() // not read is not the same as quiet
      this._verifyRounds--
      this._paint('verify')
    }, VERIFY_QUIET_MS)
    if (this._verifyTimer.unref) this._verifyTimer.unref()
  }

  /**
   * While a full-screen program is on the alternate screen, `format` returns
   * that screen only. A terminal painted then has no primary screen or
   * scrollback, so paint again when the program leaves the alternate screen.
   */
  _checkScreen() {
    if (this.closed || !this._primaryMissing || this._tracker.alt || this._phase !== 'live' || this._screenTimer) return
    const wait = this._lastScreenPaint + SCREEN_REPAINT_MIN_MS - Date.now()
    if (wait <= 0) {
      this._lastScreenPaint = Date.now()
      this._paint('screen')
      return
    }
    this._screenTimer = setTimeout(() => {
      this._screenTimer = null
      this._checkScreen()
    }, wait)
    if (this._screenTimer.unref) this._screenTimer.unref()
  }

  /** Read the screen again and repaint it: emits 'snapshot' then 'data'. */
  refresh() {
    if (this.closed || this._phase === 'handshake' || this._phase === 'opening') return Promise.resolve()
    return this._paint('refresh')
  }

  /**
   * Type into the terminal. Calls are sent one at a time, in order; input that
   * arrives meanwhile is batched, and a large paste goes out in pieces that fit
   * the server's message limit.
   *
   * The emulator's replies to terminal queries are dropped (see replyLength);
   * text inside a bracketed paste is never touched. With flow control, the
   * emulator's acknowledgements arrive here too and are taken out first. To send bytes exactly as
   * given, call link.blockCall(sessionId, blockId, 'write', {data}).
   */
  write(data) {
    if (this.closed) return
    let text = typeof data === 'string' ? data : this._decoder.write(Buffer.isBuffer(data) ? data : Buffer.from(data))
    if (text && this._flow) text = this._flow.input(text)
    if (text) text = this._withoutReplies(text)
    if (!text) return
    this._writeQueue += text
    if (!this._writing) this._pumpWrites()
  }

  _withoutReplies(text) {
    let i = 0
    if (this._inPaste) {
      const joined = this._pasteTail + text
      const end = joined.indexOf(PASTE_END)
      if (end < 0) {
        this._pasteTail = joined.slice(1 - PASTE_END.length)
        return text
      }
      this._inPaste = false
      this._pasteTail = ''
      i = end + PASTE_END.length - (joined.length - text.length)
    }
    let kept = null
    let from = 0
    for (;;) {
      const esc = text.indexOf('\x1b', i)
      if (esc < 0) break
      if (text.startsWith(PASTE_START, esc)) {
        const end = text.indexOf(PASTE_END, esc + PASTE_START.length)
        if (end < 0) {
          this._inPaste = true
          this._pasteTail = text.slice(1 - PASTE_END.length)
          break
        }
        i = end + PASTE_END.length
        continue
      }
      const len = replyLength(text, esc)
      if (len === 0) {
        i = esc + 1
        continue
      }
      if (kept === null) kept = []
      kept.push(text.slice(from, esc))
      from = i = esc + len
    }
    return kept === null ? text : kept.join('') + text.slice(from)
  }

  /** Cut the next piece off the write queue: as much as fits one request. */
  _nextWritePiece() {
    if (!this._writeOverhead) {
      const envelope = { type: 'request', id: 'rl-9007199254740991', method: 'block.method', payload: { session_id: this.sessionId, block_id: this.blockId, method: 'write', args: { data: '' } } }
      this._writeOverhead = Buffer.byteLength(JSON.stringify(envelope))
    }
    const limit = Math.min(this.link.maxMessageBytes || MIN_SERVER_MESSAGE_BYTES, WRITE_PIECE_BYTES)
    const budget = Math.max(6, limit - this._writeOverhead)
    const queue = this._writeQueue
    // In JSON a UTF-16 unit takes 1 to 6 bytes (a control character is \u00XX).
    const floor = Math.floor(budget / 6)
    let n = Math.min(queue.length, budget)
    while (n > floor) {
      const size = Buffer.byteLength(JSON.stringify(queue.slice(0, n)))
      if (size <= budget) break
      n = Math.max(floor, Math.min(n - 1, Math.floor((n * budget) / size)))
    }
    // Never cut a surrogate pair in two.
    if (n > 1 && n < queue.length && (queue.charCodeAt(n - 1) & 0xfc00) === 0xd800 && (queue.charCodeAt(n) & 0xfc00) === 0xdc00) n--
    this._writeQueue = queue.slice(n)
    return queue.slice(0, n)
  }

  async _pumpWrites() {
    this._writing = true
    try {
      while (this._writeQueue && !this.closed) {
        await this._blockCall('write', { data: this._nextWritePiece() })
      }
    } catch (err) {
      const dropped = this._writeQueue.length
      this._writeQueue = ''
      if (!this.closed) {
        safeEmit(this, 'error', makeError(`write failed${dropped ? ` (${dropped} more characters of input were dropped)` : ''}: ${err.message}`, err.code, { dropped }))
      }
    } finally {
      this._writing = false
    }
  }

  /**
   * Request a size. Applies at once if this client owns the block or nobody
   * does. Resolves when the last request was answered. A size that is not two
   * numbers of at least 1 is ignored: an unknown size is not a request for 1x1.
   */
  resize(cols, rows) {
    const size = validSize(cols, rows)
    if (this.closed || !size) return this._resizeDone || Promise.resolve()
    this.cols = size.cols
    this.rows = size.rows
    this._resizePending = size
    if (!this._resizing) this._resizeDone = this._pumpResizes()
    return this._resizeDone
  }

  async _pumpResizes() {
    this._resizing = true
    try {
      while (this._resizePending && !this.closed) {
        const { cols, rows } = this._resizePending
        this._resizePending = null
        await this._blockCall('resize', { columns: cols, rows })
      }
    } catch (err) {
      this._resizePending = null
      if (!this.closed) safeEmit(this, 'error', makeError(`resize failed: ${err.message}`, err.code))
    } finally {
      this._resizing = false
    }
  }

  /** Become the block's owner (again), so this client's size applies. */
  async takeOwnership() {
    if (this.closed) return
    const link = this.link
    await link.call('session.own_block', { session_id: this.sessionId, block_ids: [this.blockId], mode: 'take' })
    if (this.closed) {
      // Closed while the take was on its way. dispose() gave nothing up, because the block was not
      // this terminal's yet; it is now, with nothing left to show it. Give it up, unless a terminal
      // opened on the block since then means to own it. (A stream that merely dropped keeps the
      // block, like any other: see _close.)
      const next = link._streams.get(this._key)
      if (this._disposed && !link.closed && !(next && next.own)) {
        link._holdStream(this._key, link.call('session.disown_block', { session_id: this.sessionId, block_ids: [this.blockId] }, { timeoutMs: CLEANUP_TIMEOUT_MS }).catch(() => {}))
      }
      return
    }
    this.own = true
    if (this.cols) await this._blockCall('resize', { columns: this.cols, rows: this.rows })
  }

  /** Close only this stream. The block keeps running. */
  dispose() {
    this._close({ reason: 'disposed' }, 1000)
  }

  _onWsClose(info) {
    let reason
    if (info.code === 4000) reason = 'block_closed'
    else if (info.code === 1000) reason = 'stream_ended'
    else if (info.code === 1006) reason = 'connection_lost'
    else reason = 'server_closed'
    this._close({ reason, code: info.code, wsReason: info.reason, error: info.error })
  }

  _close(info, wsCode) {
    if (this.closed) return
    this.closed = true
    this._disposed = info.reason === 'disposed'
    clearTimeout(this._verifyTimer)
    clearTimeout(this._screenTimer)
    clearTimeout(this._heldTimer)
    this._verifyTimer = null
    this._screenTimer = null
    this._heldTimer = null
    if (this._flow) this._flow.stop()
    this._paused = 0 // the socket itself is read again when it is closed, see WebSocketClient.close
    this._writeQueue = ''
    this._held = []
    this._heldBytes = 0
    this._prestart = null
    this._pendingClose = null
    this._snapshotResolve()
    const link = this.link
    link._terminals.delete(this)
    if (link._streams.get(this._key) === this) link._streams.delete(this._key)
    const releasing = []
    const ws = this._ws
    // Status 1000 ends the stream on the server; anything else leaves it waiting for a resume.
    if (ws && ws.readyState === 'open' && wsCode) {
      releasing.push(new Promise((resolve) => ws.once('close', resolve)))
      ws.close(wsCode)
    }
    // Give the block up only when the consumer is done with this terminal. Ownership does not depend
    // on the stream: one that merely dropped is opened again, and letting go in between would hand
    // the terminal to the next client in line and take it back a moment later.
    if (this.own && !link.closed && info.reason === 'disposed') {
      releasing.push(link.call('session.disown_block', { session_id: this.sessionId, block_ids: [this.blockId] }, { timeoutMs: CLEANUP_TIMEOUT_MS }).catch(() => {}))
    }
    if (releasing.length) link._holdStream(this._key, Promise.all(releasing))
    const out = { reason: info.reason }
    if (info.code !== undefined) out.code = info.code
    if (info.wsReason) out.wsReason = info.wsReason
    if (this.exit) out.exitCode = this.exit.exit_code
    if (info.error) out.error = info.error
    safeEmit(this, 'close', out)
  }
}

// ---------------------------------------------------------------------------
// Control connection
// ---------------------------------------------------------------------------

/**
 * Events:
 *   'event'  ({seq, type, payload}): every server event, as sent (the message's `payload`, plus its `seq`).
 *            Session events also carry sessionId and event ({type, payload}); block events also blockId, creator, name, data.
 *   'close'  (err | undefined): the control connection ended. err.code is REX_UNRESPONSIVE when the
 *            server kept the socket open but stopped answering.
 *   'error'  (Error): a listener threw.
 */
class RexLink extends EventEmitter {
  constructor(ws, opts) {
    super()
    this.socketPath = opts.socketPath
    this.callTimeoutMs = opts.callTimeoutMs || DEFAULT_TIMEOUT_MS
    this.keepaliveMs = opts.keepaliveMs || KEEPALIVE_MS
    this.keepaliveTimeoutMs = opts.keepaliveTimeoutMs || KEEPALIVE_TIMEOUT_MS
    this.apiRevision = 0
    this.welcome = null
    this.clientId = null
    this.maxMessageBytes = 0 // the server's limit on one message, from the welcome; 0 if it gave none
    this.closed = false
    this._ws = ws
    this._nextId = 1
    this._pending = new Map()
    this._attached = new Map() // sessionId -> Promise of the attach result
    this._terminals = new Set()
    this._streams = new Map() // block -> the terminal that is open or opening on it
    this._releasing = new Map() // block -> Promise that settles when a closed terminal has let go of it
  }

  _start() {
    this._ws.startKeepalive(this.keepaliveMs, this.keepaliveTimeoutMs)
  }

  _holdStream(key, work) {
    const p = Promise.all([this._releasing.get(key), work]).then(() => {
      if (this._releasing.get(key) === p) this._releasing.delete(key)
    })
    this._releasing.set(key, p)
  }

  _onMessage(payload, isBinary) {
    if (isBinary) return
    let msg
    try {
      msg = JSON.parse(payload.toString('utf8'))
    } catch (_) {
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'response') {
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) {
        const e = msg.error
        p.reject(makeError(`${p.method}: ${e.code || 'error'}: ${e.message || JSON.stringify(e)}`, e.code || 'error', { status: e.status, method: p.method }))
      } else {
        p.resolve(msg.payload === undefined || msg.payload === null ? {} : msg.payload)
      }
    } else if (msg.type === 'event') {
      const inner = msg.payload && typeof msg.payload === 'object' ? msg.payload : {}
      const ev = { seq: msg.seq, type: inner.type, payload: inner.payload }
      if (inner.type === 'session_event' && inner.payload && typeof inner.payload === 'object') {
        ev.sessionId = inner.payload.session_id
        ev.event = inner.payload.event
        const be = ev.event && ev.event.type === 'block_event' ? ev.event.payload : null
        if (be && typeof be === 'object') {
          ev.blockId = be.block_id
          ev.creator = be.creator_name
          ev.name = be.name
          ev.data = be.payload
        }
      }
      safeEmit(this, 'event', ev)
    }
  }

  _onClose(info) {
    if (this.closed) return
    this.closed = true
    let err
    if (!this._closedLocally) {
      err = info.error || makeError(`Rex control connection closed (${info.code}${info.reason ? ' ' + info.reason : ''})`, 'REX_CLOSED')
      err.wsCode = info.code
      err.wsReason = info.reason
    }
    for (const [, p] of this._pending) {
      clearTimeout(p.timer)
      p.reject(makeError(`${p.method}: the connection to the Rex server closed`, 'REX_CLOSED', { method: p.method }))
    }
    this._pending.clear()
    for (const term of Array.from(this._terminals)) term._close({ reason: 'link_closed' }, 1000)
    safeEmit(this, 'close', err)
  }

  /**
   * Call a server method. Resolves with the result object; rejects with an Error
   * whose .code is the server's error code (not_found, conflict, ...), or
   * REX_TIMEOUT / REX_CLOSED, or REX_TOO_LARGE for a request over the server's
   * message limit (which is not sent: the server would close the connection).
   */
  call(method, params, opts) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(makeError(`${method}: the connection to the Rex server is closed`, 'REX_CLOSED', { method }))
      const id = `rl-${this._nextId++}`
      let text
      try {
        text = JSON.stringify({ type: 'request', id, method, payload: params === undefined ? {} : params })
      } catch (err) {
        return reject(makeError(`${method}: arguments are not JSON: ${err.message}`, 'REX_BAD_ARGS', { method }))
      }
      const bytes = Buffer.byteLength(text)
      if (this.maxMessageBytes && bytes > this.maxMessageBytes) {
        return reject(makeError(`${method}: the request is ${bytes} bytes, over the server's limit of ${this.maxMessageBytes}`, 'REX_TOO_LARGE', { method, bytes, limit: this.maxMessageBytes }))
      }
      const timeoutMs = (opts && opts.timeoutMs) || this.callTimeoutMs
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(makeError(`${method}: no response within ${timeoutMs} ms`, 'REX_TIMEOUT', { method }))
      }, timeoutMs)
      this._pending.set(id, { resolve, reject, timer, method })
      if (!this._ws.send(text)) {
        this._pending.delete(id)
        clearTimeout(timer)
        reject(makeError(`${method}: the connection to the Rex server is closed`, 'REX_CLOSED', { method }))
      }
    })
  }

  /** Call a block's own method by its short name, such as 'size' or 'write'. */
  blockCall(sessionId, blockId, method, args, opts) {
    return this.call('block.method', { session_id: sessionId, block_id: blockId, method, args: args || {} }, opts)
  }

  /**
   * Attach to a session (`session.attach`), once per connection. From then on
   * every event of that session, block events included, arrives via 'event'.
   * Attaching is also what allows data.connect and block ownership.
   * Resolves with the attach result: {client_id, view}.
   */
  watchSession(sessionId) {
    let p = this._attached.get(sessionId)
    if (!p) {
      p = this.call('session.attach', { session_id: sessionId })
      this._attached.set(sessionId, p)
      p.catch(() => {
        if (this._attached.get(sessionId) === p) this._attached.delete(sessionId)
      })
    }
    return p
  }

  /** Stop receiving a session's events (`session.detach`). Its terminal streams end. */
  async unwatchSession(sessionId) {
    if (!this._attached.has(sessionId)) return
    this._attached.delete(sessionId)
    await this.call('session.detach', { session_id: sessionId })
  }

  /**
   * Receive events from every session without joining any (`session.attach_all`).
   * scope 'session': session/window/block lifecycle and view changes, no block_event.
   * scope 'all': also block_event and client events.
   * Resolves with {sessions: [...]}.
   */
  watchAll(scope) {
    return this.call('session.attach_all', { event_scope: scope || 'session' })
  }

  /**
   * Open one terminal block's stream. own:true takes block ownership and sizes
   * the block to cols x rows; own:false only views it. If the open fails, the
   * block's size and ownership are put back first.
   *
   * A link has at most one terminal per block (the server allows a client one
   * stream per block): a second open while one is open or opening rejects with
   * REX_DATA_REJECTED, rejectReason 2, and changes nothing. Opening again right
   * after dispose() is fine; it waits for the old stream to be gone.
   *
   * The terminal's events start after this returns: attach listeners before
   * the next await.
   *
   * historyLines: the most scrollback a paint carries (the emulator's own limit); all of it when
   * left out. flow: true or {high, low, every, stallMs, hold, notice} turns on flow control
   * toward the emulator, which then has to be given to write() whatever the emulator sends
   * back; see OutputFlow.
   */
  async openTerminal(opts) {
    if (!opts || !opts.sessionId || !opts.blockId) throw makeError('openTerminal needs sessionId and blockId', 'REX_BAD_ARGS')
    if (this.closed) throw makeError('the connection to the Rex server is closed', 'REX_CLOSED')
    const term = new RexTerminal(this, opts)
    if (this._streams.has(term._key)) {
      throw makeError(`data stream rejected: ${REJECT_REASONS[2]} (this link already has a terminal on that block)`, 'REX_DATA_REJECTED', { rejectReason: 2 })
    }
    this._streams.set(term._key, term)
    try {
      await term._open(opts.timeoutMs || this.callTimeoutMs)
    } catch (err) {
      if (this._streams.get(term._key) === term) this._streams.delete(term._key)
      throw err
    }
    if (this.closed) {
      term._close({ reason: 'link_closed' }, 1000)
      throw makeError('the connection to the Rex server closed', 'REX_CLOSED')
    }
    this._terminals.add(term)
    // Not before the caller has the terminal and has attached its listeners.
    setImmediate(() => term._start())
    return term
  }

  /** Close the control connection and every terminal stream opened through it. */
  close() {
    if (this.closed) return
    this._closedLocally = true
    for (const term of Array.from(this._terminals)) term._close({ reason: 'link_closed' }, 1000)
    this._ws.close(1000)
  }
}

/**
 * Open /api/control and complete the hello.
 * opts: socketPath (required), clientLabel, clientName, clientVersion, clientKind,
 *       apiRevision (default 31), apiMinRevision (the oldest revision the caller can work with;
 *       an older server rejects connect() with code REX_INCOMPATIBLE), timeoutMs (connect, default 10 s), callTimeoutMs (default 10 s),
 *       keepaliveMs (default 30 s) and keepaliveTimeoutMs (default 10 s): how often every
 *       connection is pinged, and how long silence after a ping means the server is gone.
 */
function connect(opts) {
  return new Promise((resolve, reject) => {
    if (!opts || !opts.socketPath) return reject(makeError('connect needs socketPath', 'REX_BAD_ARGS'))
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS
    const ws = new WebSocketClient({ socketPath: opts.socketPath, path: '/api/control', subprotocol: CONTROL_SUBPROTOCOL, timeoutMs })
    const link = new RexLink(ws, opts)
    let settled = false
    const timer = setTimeout(() => {
      fail(makeError(`Rex server at ${opts.socketPath} did not answer the hello within ${timeoutMs} ms`, 'REX_TIMEOUT'))
    }, timeoutMs)
    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      link.closed = true
      link._closedLocally = true
      ws.close(1000)
      reject(err)
    }
    ws.on('open', () => {
      const client = {
        kind: opts.clientKind || 'other',
        platform: { darwin: 'macos', linux: 'linux', win32: 'windows', freebsd: 'freebsd' }[process.platform] || 'other',
        name: opts.clientName || 'rexlink',
        version: opts.clientVersion || '0.1.0',
      }
      if (opts.clientLabel) client.label = String(opts.clientLabel)
      const hello = { type: 'hello', api_revision: opts.apiRevision || API_REVISION, client }
      if (opts.apiMinRevision) hello.api_min_revision = opts.apiMinRevision
      ws.send(JSON.stringify(hello))
    })
    ws.on('message', (payload, isBinary) => {
      if (settled) return link._onMessage(payload, isBinary)
      if (isBinary) return
      let msg
      try {
        msg = JSON.parse(payload.toString('utf8'))
      } catch (_) {
        return fail(makeError('Rex server sent a first message that is not JSON', 'REX_PROTOCOL'))
      }
      if (!msg || msg.type !== 'welcome' || msg.protocol !== CONTROL_SUBPROTOCOL) {
        return fail(makeError(`Rex server refused the connection: ${payload.toString('utf8').slice(0, 300)}`, 'REX_PROTOCOL'))
      }
      // A server from before revisions were negotiated leaves the field out, which means 0.
      const spoken = typeof msg.api_revision === 'number' ? msg.api_revision : 0
      if (opts.apiMinRevision && spoken < opts.apiMinRevision) {
        return fail(makeError(`the Rex server speaks API revision ${spoken}, and this client needs revision ${opts.apiMinRevision} or newer`, 'REX_INCOMPATIBLE', { serverRevision: spoken, minRevision: opts.apiMinRevision }))
      }
      settled = true
      clearTimeout(timer)
      const limit = msg.limits && msg.limits.max_message_bytes
      link.welcome = msg
      link.apiRevision = spoken
      link.clientId = msg.client && msg.client.id ? msg.client.id : null
      link.maxMessageBytes = Number.isFinite(limit) && limit > 0 ? limit : 0
      link._start()
      resolve(link)
    })
    ws.on('close', (info) => {
      if (settled) return link._onClose(info)
      settled = true
      clearTimeout(timer)
      link.closed = true
      const cause = info.error
      let err
      if (cause && (cause.code === 'ENOENT' || cause.code === 'ECONNREFUSED' || cause.code === 'EACCES' || cause.code === 'REX_UNREACHABLE')) {
        err = makeError(`Rex server is not running or not reachable at ${opts.socketPath} (${cause.code === 'REX_UNREACHABLE' ? cause.message : cause.code})`, 'REX_UNREACHABLE', { cause })
      } else if (cause) {
        err = cause
      } else if (info.code === 1008) {
        // The server's answer to a hello it shares no revision with; its reason says which side to update.
        err = makeError(`the Rex server refused this client's API revisions${info.reason ? ': ' + info.reason : ''}`, 'REX_INCOMPATIBLE', { wsCode: info.code, wsReason: info.reason })
      } else {
        err = makeError(`Rex server closed the connection before the welcome (${info.code}${info.reason ? ' ' + info.reason : ''})`, 'REX_CLOSED', { wsCode: info.code, wsReason: info.reason })
      }
      reject(err)
    })
  })
}

module.exports = {
  connect,
  API_REVISION,
  // exported for tests
  WebSocketClient,
  RexApcParser,
  SnapshotScanner,
  VtTracker,
  OutputFlow,
  replyLength,
  isUserInput,
  snapshotEnd,
  paintHeadEnd,
  lastLinesStart,
  openLinkAt,
  limitPaint,
}
