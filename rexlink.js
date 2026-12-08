'use strict'
/**
 * rexlink: a zero-dependency client for a local Rex server (Unix socket, WebSocket).
 *
 *   const { connect } = require('./rexlink')
 *   const link = await connect({ socketPath, clientLabel })
 *   await link.watchSession(sessionId)
 *   const term = await link.openTerminal({ sessionId, blockId, cols, rows, own: true })
 *   term.on('data', buf => emulator.write(buf))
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
      if (this.readyState !== 'open' || this._pongTimer) return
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
          if (this.readyState !== 'open' || this._lastInbound >= sentAt) return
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

  /** Start the close handshake. 'close' follows once the server answers, or after a short wait. */
  close(code, reason) {
    if (this.readyState === 'closed' || this.readyState === 'closing') return
    if (this.readyState === 'connecting') {
      this._fail(makeError('closed before the connection opened', 'REX_CLOSED'))
      return
    }
    this.readyState = 'closing'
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
    this._drop()
  }

  /** The bytes of the sequence or character left unfinished by the output so far. */
  pending() {
    return this._partsLen ? Buffer.concat(this._parts, this._partsLen) : EMPTY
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
      return
    }
    this._emitOutput(bytes)
    if (this.closed) return
    if (this._verifyTimer) this._armVerify()
    this._checkScreen()
  }

  _emitOutput(bytes) {
    this._tracker.feed(bytes)
    safeEmit(this, 'data', bytes)
  }

  _onRexMessage(msg) {
    if (this.closed) return
    if (msg.type === 'resize') this.size = { cols: msg.cols, rows: msg.rows, owner: msg.owner === undefined ? null : msg.owner }
    else if (msg.type === 'theme') this.theme = msg
    else if (msg.type === 'child_exited') this.exit = { exit_code: msg.exit_code }
    safeEmit(this, 'message', msg)
  }

  /** The terminal's screen, scrollback and modes as escape sequences. */
  async _readScreen() {
    const first = await this._blockCall('format', FORMAT_ARGS)
    let content = typeof first.content === 'string' ? first.content : ''
    if (first.id !== undefined && first.eof !== true) {
      for (;;) {
        const part = await this._blockCall('blob_read', { id: first.id, offset: Buffer.byteLength(content, 'utf8'), max_bytes: FORMAT_MAX_BYTES })
        const data = typeof part.data === 'string' ? part.data : ''
        content += data
        if (part.eof !== false || data.length === 0) break
      }
    }
    return content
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
      safeEmit(this, 'snapshot', { reason: why, bytes: paint.length, cols: this.size && this.size.cols, rows: this.size && this.size.rows })
      if (this.closed) return
      safeEmit(this, 'data', paint)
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
   * text inside a bracketed paste is never touched. To send bytes exactly as
   * given, call link.blockCall(sessionId, blockId, 'write', {data}).
   */
  write(data) {
    if (this.closed) return
    let text = typeof data === 'string' ? data : this._decoder.write(Buffer.isBuffer(data) ? data : Buffer.from(data))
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
    await this.link.call('session.own_block', { session_id: this.sessionId, block_ids: [this.blockId], mode: 'take' })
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
    clearTimeout(this._verifyTimer)
    clearTimeout(this._screenTimer)
    this._verifyTimer = null
    this._screenTimer = null
    this._writeQueue = ''
    this._held = []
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
  replyLength,
  isUserInput,
  snapshotEnd,
}
