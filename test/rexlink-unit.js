#!/usr/bin/env node
'use strict'
/**
 * Offline tests for rexlink.js against a mock server on a temporary Unix
 * socket: WebSocket framing, the control protocol, and terminal stream parsing.
 *
 *   node test/rexlink-unit.js
 */
const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { connect, WebSocketClient, RexApcParser, SnapshotScanner, VtTracker, replyLength, snapshotEnd, isUserInput, paintHeadEnd, lastLinesStart, openLinkAt, limitPaint } = require('../rexlink')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Resolves once `cond()` holds; rejects if it does not within two seconds. */
async function waitFor(cond) {
  const until = Date.now() + 2000
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for: ${cond}`)
    await sleep(5)
  }
}
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** A server-side frame: unmasked, with the smallest length form unless `form` forces 16 or 64 bits. */
function frame(opcode, payload, { fin = true, form } = {}) {
  payload = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const n = payload.length
  let head
  if (form === 64 || n > 65535) {
    head = Buffer.alloc(10)
    head[1] = 127
    head.writeBigUInt64BE(BigInt(n), 2)
  } else if (form === 16 || n > 125) {
    head = Buffer.alloc(4)
    head[1] = 126
    head.writeUInt16BE(n, 2)
  } else {
    head = Buffer.alloc(2)
    head[1] = n
  }
  head[0] = (fin ? 0x80 : 0) | opcode
  return Buffer.concat([head, payload])
}

/** Mock server: does the upgrade, parses client frames, hands each connection to `onConn`. */
function mockServer(onConn, { badAccept = false, status = 101 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexlink-'))
  const sock = path.join(dir, 's.sock')
  const control = { pong: false, sockets: new Set() } // pong: answer the client's pings, as the real server does (true, or a function of the connection)
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0)
    let upgraded = false
    control.sockets.add(socket)
    socket.on('close', () => control.sockets.delete(socket))
    const conn = { socket, frames: [], path: null, onFrame: null, send: (op, p, o) => socket.write(frame(op, p, o)) }
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) return
        const head = buf.subarray(0, end).toString()
        buf = buf.subarray(end + 4)
        conn.path = head.split(' ')[1]
        const key = /sec-websocket-key: (.+)\r?/i.exec(head)[1].trim()
        const proto = /sec-websocket-protocol: (.+)\r?/i.exec(head)[1].trim()
        if (status !== 101) {
          socket.end(`HTTP/1.1 ${status} Forbidden\r\nContent-Length: 17\r\n\r\n{"error":"nope"}\n`)
          return
        }
        const accept = badAccept ? 'AAAA' : crypto.createHash('sha1').update(key + GUID).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${proto}\r\n\r\n`)
        upgraded = true
        onConn(conn)
      }
      for (;;) {
        if (buf.length < 2) return
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          off = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          off = 10
        }
        const masked = (buf[1] & 0x80) !== 0
        if (buf.length < off + (masked ? 4 : 0) + len) return
        const payload = Buffer.from(buf.subarray(off + (masked ? 4 : 0), off + (masked ? 4 : 0) + len))
        if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[off + (i & 3)]
        const f = { opcode: buf[0] & 0x0f, fin: (buf[0] & 0x80) !== 0, masked, payload }
        buf = buf.subarray(off + (masked ? 4 : 0) + len)
        conn.frames.push(f)
        if (f.opcode === 9 && (typeof control.pong === 'function' ? control.pong(conn) : control.pong)) socket.write(frame(10, f.payload))
        if (conn.onFrame) conn.onFrame(f)
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(sock, () =>
      resolve({
        sock,
        control,
        close: () => {
          for (const socket of control.sockets) socket.destroy()
          server.close()
          fs.rmSync(dir, { recursive: true, force: true })
        },
      }),
    )
  })
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('upgrade: a wrong Sec-WebSocket-Accept is refused', async () => {
  const srv = await mockServer(() => {}, { badAccept: true })
  const ws = new WebSocketClient({ socketPath: srv.sock, path: '/api/control', subprotocol: 'rex.control.v1', timeoutMs: 2000 })
  const info = await new Promise((r) => ws.on('close', r))
  assert.match(info.error.message, /Sec-WebSocket-Accept/)
  srv.close()
})

test('upgrade: a non-101 answer rejects connect() with the status', async () => {
  const srv = await mockServer(() => {}, { status: 403 })
  await assert.rejects(connect({ socketPath: srv.sock, timeoutMs: 2000 }), (e) => e.code === 'REX_UPGRADE_REFUSED' && e.status === 403)
  srv.close()
})

test('connect: a missing socket rejects with REX_UNREACHABLE', async () => {
  await assert.rejects(connect({ socketPath: path.join(os.tmpdir(), 'rexlink-no-such.sock') }), (e) => e.code === 'REX_UNREACHABLE')
})

test('connect: a server that never welcomes times out', async () => {
  const srv = await mockServer(() => {})
  await assert.rejects(connect({ socketPath: srv.sock, timeoutMs: 150 }), (e) => e.code === 'REX_TIMEOUT')
  srv.close()
})

test('frames: split per byte, coalesced, fragmented, 16/64-bit lengths, ping, close', async () => {
  let conn
  const srv = await mockServer((c) => (conn = c))
  const ws = new WebSocketClient({ socketPath: srv.sock, path: '/x', subprotocol: 'p', timeoutMs: 2000 })
  const got = []
  ws.on('message', (b, bin) => got.push([bin, b]))
  await new Promise((r) => ws.on('open', r))
  const big16 = crypto.randomBytes(40000)
  const big64 = crypto.randomBytes(70000)
  const wire = Buffer.concat([
    frame(1, 'hello'),
    frame(2, big16),
    frame(2, big64),
    frame(2, Buffer.from('tiny'), { form: 64 }),
    frame(2, Buffer.from('small'), { form: 16 }),
    frame(1, 'frag-', { fin: false }),
    frame(9, 'pingdata'), // control frame inside a fragmented message
    frame(0, 'men', { fin: false }),
    frame(0, 'ted'),
    frame(2, Buffer.alloc(0)),
  ])
  // First 300 bytes one at a time, then the rest in odd-sized chunks, then nothing left.
  for (let i = 0; i < 300; i++) {
    conn.socket.write(wire.subarray(i, i + 1))
    if (i % 50 === 0) await sleep(1)
  }
  for (let i = 300; i < wire.length; i += 7919) conn.socket.write(wire.subarray(i, i + 7919))
  await sleep(150)
  assert.strictEqual(got.length, 7)
  assert.deepStrictEqual([got[0][0], got[0][1].toString()], [false, 'hello'])
  assert.ok(got[1][1].equals(big16) && got[2][1].equals(big64))
  assert.strictEqual(got[3][1].toString(), 'tiny')
  assert.strictEqual(got[4][1].toString(), 'small')
  assert.deepStrictEqual([got[5][0], got[5][1].toString()], [false, 'frag-mented'])
  assert.strictEqual(got[6][1].length, 0)
  const pong = conn.frames.find((f) => f.opcode === 0xa)
  assert.ok(pong && pong.masked && pong.payload.toString() === 'pingdata', 'ping answered with a masked pong')

  // Client to server: masking, and all three length forms.
  conn.frames.length = 0
  ws.send('text')
  ws.send(big16)
  ws.send(big64)
  await sleep(150)
  assert.deepStrictEqual(conn.frames.map((f) => [f.opcode, f.masked, f.payload.length]), [[1, true, 4], [2, true, 40000], [2, true, 70000]])
  assert.ok(conn.frames[1].payload.equals(big16) && conn.frames[2].payload.equals(big64))

  // Server-initiated close: the client echoes the status and reports it.
  conn.frames.length = 0
  const closed = new Promise((r) => ws.on('close', r))
  const body = Buffer.concat([Buffer.from([0x0f, 0xa0]), Buffer.from('block closed')])
  conn.send(8, body)
  conn.onFrame = (f) => f.opcode === 8 && conn.socket.end()
  const info = await closed
  assert.deepStrictEqual([info.code, info.reason, info.clean], [4000, 'block closed', true])
  assert.ok(conn.frames.some((f) => f.opcode === 8 && f.payload.readUInt16BE(0) === 4000), 'close echoed')
  srv.close()
})

test('frames: client-initiated close completes the handshake', async () => {
  let conn
  const srv = await mockServer((c) => {
    conn = c
    c.onFrame = (f) => {
      if (f.opcode === 8) {
        c.send(8, f.payload)
        c.socket.end()
      }
    }
  })
  const ws = new WebSocketClient({ socketPath: srv.sock, path: '/x', subprotocol: 'p', timeoutMs: 2000 })
  await new Promise((r) => ws.on('open', r))
  const closed = new Promise((r) => ws.on('close', r))
  ws.close(1000)
  const info = await closed
  assert.deepStrictEqual([info.code, info.clean], [1000, true])
  assert.strictEqual(conn.frames[0].payload.readUInt16BE(0), 1000)
  srv.close()
})

test('apc parser: every pair of split points gives the same output and messages', () => {
  const nonce = '9876543210123456789'
  const msg = (o) => `\x1b_rex1;${nonce};${JSON.stringify(o)}\x1b\\`
  const stream = Buffer.from(
    'abc' + msg({ type: 'resize', cols: 80, rows: 24 }) + 'd\x1b_other-apc\x1b\\e\x1b_rex1;111;{"type":"x"}\x1b\\f\x1b[1mg\x1b_rex' + msg({ type: 'child_exited', exit_code: 0 }) + '\x1b_re',
    'latin1',
  )
  const wantData = 'abcd\x1b_other-apc\x1b\\e\x1b_rex1;111;{"type":"x"}\x1b\\f\x1b[1mg\x1b_rex'
  for (let i = 0; i <= stream.length; i++) {
    for (let j = i; j <= stream.length; j += 3) {
      const data = []
      const msgs = []
      const p = new RexApcParser(nonce, (b) => data.push(Buffer.from(b)), (m) => msgs.push(m))
      p.feed(stream.subarray(0, i))
      p.feed(stream.subarray(i, j))
      p.feed(stream.subarray(j))
      assert.strictEqual(Buffer.concat(data).toString('latin1'), wantData, `split ${i},${j}`)
      assert.deepStrictEqual(msgs.map((m) => m.type), ['resize', 'child_exited'], `split ${i},${j}`)
      assert.strictEqual(p.held.toString('latin1'), '\x1b_re')
    }
  }
})

test('snapshotEnd: finds FINISH across partial input', () => {
  const rec = (tag, n) => {
    const b = Buffer.alloc(10 + n, 0x1b)
    b.writeUInt16LE(tag, 0)
    b.writeUInt32LE(n, 2)
    return b
  }
  const snap = Buffer.concat([Buffer.from('GHOSTSNP\x01\x00', 'latin1'), rec(1, 300), rec(2, 0), rec(4, 6), rec(6, 0)])
  const whole = Buffer.concat([snap, Buffer.from('tail')])
  for (let n = 0; n < whole.length; n++) {
    const state = { scan: 0 }
    assert.strictEqual(snapshotEnd(whole.subarray(0, n), state), n >= snap.length ? snap.length : -1, `prefix ${n}`)
  }
  assert.strictEqual(snapshotEnd(Buffer.from('hello world, no snapshot'), { scan: 0 }), -2)
  assert.strictEqual(snapshotEnd(Buffer.from('GHOSTSNP\x02\x00more', 'latin1'), { scan: 0 }), -2)
})

/**
 * A mock Rex: control connection with hello/welcome and a few methods, and data streams.
 * script(conn, nonce, n) runs after each data stream's WELCOME (n counts streams from 1).
 * opts.onRequest(m, reply, error, state) may answer a request itself by returning true.
 * opts.onData(conn, welcome, n) replaces the WELCOME and the script altogether.
 */
async function mockRex(script, opts = {}) {
  const state = { requests: [], control: null, data: null, datas: [], writes: [], sent: [] }
  const nonce = 1234567890123456789n
  const m = (o) => `\x1b_rex1;${nonce};${JSON.stringify(o)}\x1b\\`
  const srv = await mockServer((c) => {
    if (c.path === '/api/control') {
      state.control = c
      c.event = (payload, seq) => c.send(1, JSON.stringify({ type: 'event', seq, payload }))
      c.onFrame = (f) => {
        if (f.opcode !== 1) return
        const msg = JSON.parse(f.payload.toString())
        if (msg.type === 'hello') {
          state.hello = msg
          if (opts.refuse) return c.send(8, Buffer.concat([Buffer.from([0x03, 0xf0]), Buffer.from(opts.refuse)]))
          const welcome = { type: 'welcome', protocol: 'rex.control.v1', limits: { max_message_bytes: opts.limit || 1048576 }, client: { id: 'client:mock', reconnect_token: 't' }, api_revision: 31, api_server_revision: 31 }
          if (opts.revision !== undefined) welcome.api_revision = opts.revision
          if (opts.revision === null) delete welcome.api_revision
          return c.send(1, JSON.stringify(welcome))
        }
        state.requests.push(msg)
        state.sent.push(f.payload.length)
        const reply = (payload) => c.send(1, JSON.stringify({ type: 'response', id: msg.id, seq: 0, payload }))
        const error = (code, message, status) => c.send(1, JSON.stringify({ type: 'response', id: msg.id, seq: 0, error: { code, message, status } }))
        if (opts.onRequest && opts.onRequest(msg, reply, error, state) === true) return
        if (msg.method === 'never') return
        if (msg.method === 'fail') return error('not_found', 'block not found', 404)
        if (msg.method === 'session.attach') return reply({ client_id: 'client:mock', view: { windows: [] } })
        if (msg.method === 'data.connect') return reply({ ticket: Buffer.from('0123456789abcdef').toString('base64url'), expires_in_ms: 60000 })
        if (msg.method === 'block.method' && msg.payload.method === 'format') return setTimeout(() => reply({ content: 'SCREEN', total: 6, eof: true }), 30)
        if (msg.method === 'block.method' && msg.payload.method === 'write') {
          state.writes.push(msg.payload.args.data)
          return setTimeout(() => reply({ bytes_written: 1 }), 5)
        }
        reply({})
      }
    } else {
      state.data = c
      state.datas.push(c)
      c.onFrame = (f) => {
        if (f.opcode !== 2 || c.welcomed) return
        c.welcomed = true
        state.helloBytes = f.payload
        const w = Buffer.alloc(32)
        w[0] = 0x81
        w.writeUInt32LE(60000, 20)
        w.writeBigUInt64LE(nonce, 24)
        if (opts.onData) return opts.onData(c, w, state.datas.length)
        c.send(2, w)
        if (script) script(c, nonce.toString(), state.datas.length)
      }
    }
  })
  return { srv, state, nonce: nonce.toString(), m }
}

/** method names of the requests the mock received, block methods as block.method:name */
const names = (state) => state.requests.map((r) => r.method + (r.payload && r.payload.method ? ':' + r.payload.method : ''))
const EMPTY_SNAPSHOT = Buffer.from('GHOSTSNP\x01\x00\x06\x00\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')

test('control: hello, call, error code, timeout, events, close', async () => {
  const { srv, state } = await mockRex()
  const link = await connect({ socketPath: srv.sock, clientLabel: 'unit', callTimeoutMs: 2000 })
  assert.strictEqual(link.apiRevision, 31)
  assert.strictEqual(link.maxMessageBytes, 1048576)
  assert.strictEqual(state.hello.api_revision, 31)
  assert.strictEqual(state.hello.client.label, 'unit')
  assert.deepStrictEqual(await link.call('anything', { a: 1 }), {})
  assert.deepStrictEqual(state.requests[0].payload, { a: 1 })
  await assert.rejects(link.call('fail', {}), (e) => e.code === 'not_found' && e.status === 404 && /block not found/.test(e.message))
  await assert.rejects(link.call('never', {}, { timeoutMs: 80 }), (e) => e.code === 'REX_TIMEOUT')
  const events = []
  link.on('event', (ev) => {
    events.push(ev)
    throw new Error('a throwing listener must not break the link')
  })
  link.on('error', () => {})
  state.control.event({ type: 'session_event', payload: { session_id: 'session:1', event: { type: 'block_event', payload: { block_id: 'block:1', creator_name: 'com.superlogical.terminal', name: 'child_exited', payload: { exit_code: 2 } } } } }, 1)
  state.control.event({ type: 'session_destroyed', payload: { session_id: 'session:1' } }, 2)
  await sleep(50)
  assert.deepStrictEqual(events.map((e) => [e.seq, e.type, e.sessionId, e.blockId, e.name]), [[1, 'session_event', 'session:1', 'block:1', 'child_exited'], [2, 'session_destroyed', undefined, undefined, undefined]])
  assert.deepStrictEqual(events[0].data, { exit_code: 2 })
  // Server goes away: pending calls fail, 'close' carries an error.
  const closed = new Promise((r) => link.on('close', r))
  const pending = link.call('never', {})
  state.control.socket.destroy()
  const err = await closed
  assert.ok(err instanceof Error)
  await assert.rejects(pending, (e) => e.code === 'REX_CLOSED')
  await assert.rejects(link.call('x', {}), (e) => e.code === 'REX_CLOSED')
  srv.close()
})

test('connect: a server that is too old is reported as incompatible, whichever way it says so', async () => {
  // it negotiates down to a revision below the one asked for
  const old = await mockRex(null, { revision: 24 })
  await assert.rejects(connect({ socketPath: old.srv.sock, apiMinRevision: 31 }), (e) => e.code === 'REX_INCOMPATIBLE' && e.serverRevision === 24 && e.minRevision === 31)
  assert.strictEqual(old.state.hello.api_min_revision, 31)
  old.srv.close()
  // it predates revisions and sends none: that means 0
  const ancient = await mockRex(null, { revision: null })
  await assert.rejects(connect({ socketPath: ancient.srv.sock, apiMinRevision: 31 }), (e) => e.code === 'REX_INCOMPATIBLE' && e.serverRevision === 0)
  ancient.srv.close()
  // it shares no revision with the client and closes with 1008
  const refusing = await mockRex(null, { refuse: 'no common API revision: update the client' })
  await assert.rejects(connect({ socketPath: refusing.srv.sock, apiMinRevision: 31 }), (e) => e.code === 'REX_INCOMPATIBLE' && e.wsCode === 1008 && /update the client/.test(e.message))
  refusing.srv.close()
  // without a minimum, an older server is accepted as before
  const fine = await mockRex(null, { revision: 24 })
  const link = await connect({ socketPath: fine.srv.sock })
  assert.strictEqual(link.apiRevision, 24)
  assert.strictEqual(fine.state.hello.api_min_revision, undefined)
  link.close()
  fine.srv.close()
})

test('control: a request over the message limit is refused here and never sent', async () => {
  const { srv, state } = await mockRex(null, { limit: 70000 })
  const link = await connect({ socketPath: srv.sock })
  await assert.rejects(link.call('big', { pad: 'x'.repeat(70000) }), (e) => e.code === 'REX_TOO_LARGE' && e.limit === 70000 && e.bytes > 70000)
  assert.deepStrictEqual(await link.call('small', { pad: 'x'.repeat(60000) }), {})
  assert.deepStrictEqual(names(state), ['small'])
  assert.strictEqual(link.closed, false)
  link.close()
  srv.close()
})

test('keepalive: a server that stops answering is reported, on the control connection and on a stream', async () => {
  for (const what of ['control', 'stream']) {
    const { srv, state } = await mockRex((c) => c.send(2, EMPTY_SNAPSHOT))
    srv.control.pong = true
    const link = await connect({ socketPath: srv.sock, keepaliveMs: 120, keepaliveTimeoutMs: 100 })
    const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: true })
    const linkClosed = new Promise((r) => link.on('close', r))
    const termClosed = new Promise((r) => term.on('close', r))
    await sleep(600)
    assert.ok(!link.closed && !term.closed, 'answered pings keep both connections open')
    assert.ok(state.control.frames.filter((f) => f.opcode === 9).length >= 3 && state.data.frames.filter((f) => f.opcode === 9).length >= 3, 'both are pinged')
    if (what === 'control') {
      srv.control.pong = false // frozen: sockets stay open, nothing is answered
      const err = await linkClosed
      assert.strictEqual(err.code, 'REX_UNRESPONSIVE')
      // Its stream is frozen too; whichever of the two is noticed first closes the terminal.
      assert.ok(['link_closed', 'connection_lost'].includes((await termClosed).reason))
    } else {
      state.data.socket.pause()
      const info = await termClosed
      assert.deepStrictEqual([info.reason, info.code, info.error.code], ['connection_lost', 1006, 'REX_UNRESPONSIVE'])
      await sleep(50)
      assert.ok(!link.closed, 'the control connection is unaffected')
      assert.ok(!names(state).includes('session.disown_block'), 'a lost stream does not give the block up: ownership does not depend on the stream, and the consumer opens it again')
      link.close()
    }
    srv.close()
  }
})

test('frames: one 24 MiB frame in small chunks is joined once', async () => {
  const payload = Buffer.alloc(24 * 1024 * 1024)
  for (let i = 0; i < payload.length; i += 4099) payload[i] = i & 0xff
  const srv = await mockServer((c) => {
    c.socket.write(Buffer.concat([frame(2, payload), frame(1, 'after')]))
  })
  const ws = new WebSocketClient({ socketPath: srv.sock, path: '/x', subprotocol: 'p', timeoutMs: 5000 })
  const got = []
  const t0 = Date.now()
  await new Promise((resolve) => {
    ws.on('message', (b) => got.push(b) === 2 && resolve())
    ws.on('close', resolve)
  })
  assert.strictEqual(got.length, 2)
  assert.ok(got[0].equals(payload) && got[1].toString() === 'after')
  // Re-copying the buffer on every chunk took about 6 s for this frame; joined once it takes well under 0.5 s.
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`)
  ws.close()
  srv.close()
})

test('snapshot scanner: any chunking, unknown layouts, and streams without a snapshot', () => {
  const rec = (tag, n) => {
    const b = Buffer.alloc(10 + n, 0x1b)
    b.writeUInt16LE(tag, 0)
    b.writeUInt32LE(n, 2)
    return b
  }
  const marker = Buffer.from('\x1b_rex1;42;', 'latin1')
  const run = (stream, sizes) => {
    const s = new SnapshotScanner(marker)
    const rest = []
    let pos = 0
    let k = 0
    while (pos < stream.length) {
      const chunk = stream.subarray(pos, pos + sizes[k++ % sizes.length])
      pos += chunk.length
      if (rest.length) {
        rest.push(chunk)
        continue
      }
      const off = s.feed(chunk)
      if (off >= 0) rest.push(s.carry, chunk.subarray(off))
    }
    return { kind: s.kind, bytes: s.bytes, rest: Buffer.concat(rest).toString('latin1') }
  }
  const after = '\x1b_rex1;42;{"type":"resize"}\x1b\\output'
  const known = Buffer.concat([Buffer.from('GHOSTSNP\x01\x00', 'latin1'), rec(1, 300), rec(2, 0), rec(4, 70000), rec(3, 5), rec(6, 0)])
  const unknown = Buffer.concat([Buffer.from('GHOSTSNP\x07\x00', 'latin1'), crypto.randomBytes(5000).map((b) => (b === 0x1b ? 0 : b))])
  for (const sizes of [[1], [2, 3], [7, 1, 64], [9], [10], [11], [65536], [1 << 20]]) {
    assert.deepStrictEqual(run(Buffer.concat([known, Buffer.from(after, 'latin1')]), sizes), { kind: 'ghostty', bytes: known.length, rest: after }, `known ${sizes}`)
    assert.deepStrictEqual(run(Buffer.concat([unknown, Buffer.from(after, 'latin1')]), sizes), { kind: 'unknown', bytes: unknown.length, rest: after }, `unknown ${sizes}`)
    assert.deepStrictEqual(run(Buffer.from('GHOSTLY output, no snapshot', 'latin1'), sizes), { kind: 'none', bytes: 0, rest: 'GHOSTLY output, no snapshot' }, `none ${sizes}`)
  }
})

test('vt tracker: the unfinished sequence, at every split point', () => {
  const stream = Buffer.from('plain \x1b[1;31mred\x1b]0;title é\x07 \x1b(B\x1bPdcs\x07still\x1b\\ \x1b_apc\x1b\\ 漢😀 \x1b[?1049h alt \x1b[?25;1049l x\x1b[38;2;1', 'utf8')
  // For every prefix: what a parser would still be holding at its end.
  const expectPending = (prefix) => {
    const s = prefix.toString('latin1')
    const esc = s.lastIndexOf('\x1b')
    if (esc >= 0) {
      const t = s.slice(esc)
      const open =
        t === '\x1b' ||
        /^\x1b\[[\x20-\x3f]*$/.test(t) ||
        /^\x1b\][^\x07]*$/.test(t) ||
        /^\x1b[P_][\s\S]*$/.test(t) ||
        /^\x1b[\x20-\x2f]+$/.test(t)
      if (open) return t
    }
    // otherwise only an unfinished UTF-8 character can be pending
    let k = prefix.length
    while (k > 0 && prefix.length - k < 3 && (prefix[k - 1] & 0xc0) === 0x80) k--
    if (k === 0) return ''
    const lead = prefix[k - 1]
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 ? 2 : 1
    return need > prefix.length - k + 1 ? prefix.subarray(k - 1).toString('latin1') : ''
  }
  for (let i = 0; i <= stream.length; i++) {
    for (let j = i; j <= stream.length; j++) {
      const t = new VtTracker()
      t.feed(stream.subarray(0, i))
      t.feed(stream.subarray(i, j))
      assert.strictEqual(t.pending().toString('latin1'), expectPending(stream.subarray(0, j)), `prefix ${j} split at ${i}`)
    }
  }
  const t = new VtTracker()
  const altAt = []
  for (let i = 0; i < stream.length; i += 3) {
    t.feed(stream.subarray(i, i + 3))
    altAt.push(t.alt)
  }
  const on = Math.floor((stream.indexOf('\x1b[?1049h') + 7) / 3)
  const off = Math.floor((stream.indexOf('\x1b[?25;1049l') + 10) / 3)
  assert.deepStrictEqual(altAt, altAt.map((_, k) => k >= on && k < off), 'alternate screen is tracked across chunks')
})

test('vt tracker: where bytes of our own can go without changing how the rest is read', () => {
  const B = (piece) => (Buffer.isBuffer(piece) ? piece : Buffer.from(piece, 'utf8'))
  const han = B('漢')
  /** safePoint() for the last of `pieces`, fed one after the other. */
  const at = (...pieces) => {
    const t = new VtTracker()
    for (const p of pieces) t.feed(B(p))
    return t.safePoint(B(pieces[pieces.length - 1]))
  }
  // After a control character or a whole escape sequence, where the emulator remembers no character...
  assert.strictEqual(at('one\r\n'), 5)
  assert.strictEqual(at('\x1b[1mé'), 4, 'after the sequence, not after the é: an accent may follow that')
  assert.strictEqual(at('x\x1b]0;title\x07é'), 11)
  assert.strictEqual(at('é\té'), 3)
  // ...or before an ASCII character, which depends on nothing before it.
  assert.strictEqual(at('cafe'), 3, 'not after the e: U+0301 may follow')
  assert.strictEqual(at('ab-'), 2, 'not after the dash: CSI 9 b may follow, which repeats it')
  assert.strictEqual(at('กิน ข้าว'), 9, 'before the space')
  assert.strictEqual(at('x'), 0)
  // Never inside an escape sequence or a character, and never in the text of an unfinished string.
  assert.strictEqual(at('abc\x1b[38;2;1'), 2)
  assert.strictEqual(at(Buffer.concat([B('ab'), han.subarray(0, 2)])), 1, 'a character the piece cuts in two is not there yet')
  assert.strictEqual(at(Buffer.concat([B('\n'), han.subarray(0, 1)])), 1)
  assert.strictEqual(at('\x1b[0m▀\x1b[38;5;1'), 4, 'after the last whole sequence')
  assert.strictEqual(at('a\x1b]8;;http://x/y z\x1b'), 0, 'the text of the string that the ESC is about to end is not plain text')
  assert.strictEqual(at('\x1b]1337;File=:AAAA'), -1)
  assert.strictEqual(at('\x1b]1337;File=:AAAA', 'BBBB BBBB'), -1, 'a piece that lies inside a string has no place')
  assert.strictEqual(at('\x1b]1337;File=:AAAA', 'BB\x07กิ'), 3, 'until the string ends')
  assert.strictEqual(at('\x1bPq#0;2;0;0;0', '~~\x18ก'), 3, 'CAN ends a string too')
  // A piece with no such place: text with nothing in it but characters beyond ASCII.
  assert.strictEqual(at('กินข้าว'), -1)
  assert.strictEqual(at('e', '\u0301'), -1)
  assert.strictEqual(at(han.subarray(0, 2)), -1)
  assert.strictEqual(at(han.subarray(0, 2), Buffer.concat([han.subarray(2), B('é')])), -1)
  assert.strictEqual(at(han.subarray(0, 2), Buffer.concat([han.subarray(2), B('é!')])), 3)
  assert.strictEqual(at('x\x7fé'), 0, 'DEL is not a control character the emulator acts on')
  assert.strictEqual(at(''), -1)
  // At every cut of a stream into three: the place is between sequences and characters, and it follows a control
  // character or a sequence, or precedes an ASCII character.
  const stream = B('cafe\u0301 \x1b[1;31mre\u0301d\x1b]0;title é\x07กิน\r\n-\x1b[9b \x1bPdcs\x07still\x1b\\漢😀\x1b[?25l▀\x1b[38;2;1;2;3m▀\tx\x1b(B\x1b[38;2;1')
  /** Is the end of `prefix` inside a sequence (the ESC that opens it included) or a character? */
  const inside = (prefix) => {
    const t = new VtTracker()
    t.feed(prefix)
    return t.pending().length > 0
  }
  let places = 0
  for (let i = 0; i <= stream.length; i++) {
    for (let j = i; j <= stream.length; j++) {
      const t = new VtTracker()
      t.feed(stream.subarray(0, i))
      const piece = stream.subarray(i, j)
      t.feed(piece)
      const p = t.safePoint(piece)
      if (p < 0) continue
      places++
      const where = `piece ${i}-${j}, place ${p}`
      assert.ok(p <= piece.length && !inside(stream.subarray(0, i + p)), `${where}: between sequences and characters`)
      const afterControl = p > 0 && piece[p - 1] < 0x20
      const afterSequence = p > 0 && inside(stream.subarray(0, i + p - 1)) && piece[p - 1] < 0x80
      const beforeAscii = p < piece.length && piece[p] < 0x7f && piece[p] !== 0x1b
      assert.ok(afterControl || afterSequence || beforeAscii, `${where}: after a control character or a sequence, or before an ASCII character`)
    }
  }
  assert.ok(places > 3000, `${places} places checked`)
})

test('input filter: terminal replies are recognised, keys are not', () => {
  const replies = ['\x1b[7;9R', '\x1b[1;1R', '\x1b[1;17R', '\x1b[?7;9R', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?997;1n', '\x1b[?2026;2$y', '\x1b[?0u', '\x1b[8;30;100t', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', '\x1b]4;1;rgb:ff/00/00\x07', '\x1bP>|xterm.js(5.5.0)\x1b\\', '\x1bP1$r0m\x1b\\', '\x1b_Gi=1;OK\x1b\\']
  for (const r of replies) assert.strictEqual(replyLength(r + 'x', 0), r.length, JSON.stringify(r))
  const keys = ['\x1b[A', '\x1b[1;5R', '\x1b[1;2R', '\x1bOR', '\x1b[I', '\x1b[O', '\x1b[<0;10;5M', '\x1b[97;5u', '\x1b[27;5;13~', '\x1b[3~', '\x1b[c', '\x1b]', '\x1bP', '\x1b]11;unfinished', '\x1b]x\x1bq', '\x1bPab\x07', '\x1b[7;9', '\x1b', '\x1b[\r\n1n', '\x1bb']
  for (const k of keys) assert.strictEqual(replyLength(k, 0), 0, JSON.stringify(k))
})

test('terminal: snapshot split across messages, paint, held output, rex messages, ordered writes, block close', async () => {
  const rec = (tag, n) => {
    const b = Buffer.alloc(10 + n, 0x5f)
    b.writeUInt16LE(tag, 0)
    b.writeUInt32LE(n, 2)
    return b
  }
  const { srv, state } = await mockRex((c, nonce) => {
    const m = (o) => `\x1b_rex1;${nonce};${JSON.stringify(o)}\x1b\\`
    const snap = Buffer.concat([Buffer.from('GHOSTSNP\x01\x00', 'latin1'), rec(1, 5000), rec(3, 17), rec(6, 0)])
    const after = Buffer.from(m({ type: 'resize', cols: 80, rows: 24, owner: null }) + 'during-paint;', 'latin1')
    c.send(2, snap.subarray(0, 7))
    c.send(2, snap.subarray(7, 3000))
    c.send(2, Buffer.concat([snap.subarray(3000), after.subarray(0, 20)]))
    setTimeout(() => c.send(2, after.subarray(20)), 5)
    const live = Buffer.from('live1' + m({ type: 'theme', background: '000000' }) + 'live2\x1b_foreign\x1b\\' + m({ type: 'child_exited', exit_code: 7 }), 'latin1')
    setTimeout(() => {
      for (let i = 0; i < live.length; i += 5) c.send(2, live.subarray(i, i + 5))
    }, 120)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 'session:1', blockId: 'block:1', cols: 80, rows: 24, own: true })
  const log = []
  term.on('snapshot', (i) => log.push(['snapshot', i.reason]))
  term.on('data', (b) => log.push(['data', b.toString('latin1')]))
  term.on('message', (msg) => log.push(['message', msg.type]))
  const closed = new Promise((r) => term.on('close', r))
  assert.deepStrictEqual(names(state).slice(0, 5), ['session.attach', 'block.method:size', 'session.own_block', 'block.method:resize', 'data.connect'])
  assert.deepStrictEqual(state.requests[3].payload.args, { columns: 80, rows: 24 })
  assert.strictEqual(state.helloBytes[0], 0x01)
  assert.strictEqual(state.helloBytes.subarray(1).toString(), '0123456789abcdef')
  for (let i = 0; i < 20; i++) term.write(i % 2 ? `k${i};` : Buffer.from(`k${i};`))
  term.write(Buffer.from('é').subarray(0, 1))
  term.write(Buffer.from('é').subarray(1))
  await sleep(400)
  const data = log.filter((e) => e[0] === 'data').map((e) => e[1]).join('')
  const firstPaint = log.findIndex((e) => e[0] === 'data')
  assert.deepStrictEqual(log[firstPaint - 1], ['snapshot', 'open'], "'snapshot' comes just before the paint")
  assert.strictEqual(log[firstPaint][1], '\x1bcSCREEN')
  assert.strictEqual(term.snapshotBytes, 10 + 5010 + 27 + 10)
  assert.ok(!data.includes('rex1;'), 'no rex message in data')
  assert.ok(!data.includes('GHOSTSNP') && !data.includes('_____'), 'no snapshot bytes in data')
  // Held output is replayed after the paint; the quiet stream then triggers one verify repaint.
  const cleaned = data.split('\x1bcSCREEN').join('|')
  assert.strictEqual(cleaned, '|during-paint;live1live2\x1b_foreign\x1b\\|')
  assert.deepStrictEqual(log.filter((e) => e[0] === 'snapshot').map((e) => e[1]), ['open', 'verify'])
  assert.deepStrictEqual(log.filter((e) => e[0] === 'message').map((e) => e[1]), ['resize', 'theme', 'child_exited'])
  assert.deepStrictEqual([term.size.cols, term.theme.background, term.exit.exit_code], [80, '000000', 7])
  assert.strictEqual(state.writes.join(''), Array.from({ length: 20 }, (_, i) => `k${i};`).join('') + 'é')
  assert.ok(state.writes.length < 21, 'writes were batched while one was in flight')
  state.data.send(8, Buffer.concat([Buffer.from([0x0f, 0xa0]), Buffer.from('block closed')]))
  state.data.onFrame = (f) => f.opcode === 8 && state.data.socket.end()
  assert.deepStrictEqual(await closed, { reason: 'block_closed', code: 4000, wsReason: 'block closed', exitCode: 7 })
  link.close()
  srv.close()
})

test('terminal: what shares a socket read with the WELCOME still reaches listeners attached after the await', async () => {
  const { srv, m } = await mockRex(null, {
    onData: (c, welcome) => {
      const stream = Buffer.concat([EMPTY_SNAPSHOT, Buffer.from(m({ type: 'resize', cols: 132, rows: 43, owner: 'client:other' }) + m({ type: 'theme', background: '101010' }) + 'early output' + m({ type: 'child_exited', exit_code: 3 }), 'latin1')])
      // One write: the client parses all of it before openTerminal()'s promise can continue.
      c.socket.write(Buffer.concat([frame(2, welcome), frame(2, stream), frame(8, Buffer.concat([Buffer.from([0x0f, 0xa0]), Buffer.from('block closed')]))]))
      c.onFrame = (f) => f.opcode === 8 && c.socket.end()
    },
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  assert.deepStrictEqual([term.size, term.exit, term.closed], [null, null, false], 'nothing has been processed yet')
  const got = []
  term.on('message', (msg) => got.push(msg.type))
  term.on('close', (info) => got.push('close:' + info.reason + ':' + info.exitCode))
  await sleep(150)
  assert.deepStrictEqual(got, ['resize', 'theme', 'child_exited', 'close:block_closed:3'])
  link.close()
  srv.close()
})

test('terminal: output that arrived before the screen was asked for is in the paint and is not replayed', async () => {
  const { srv, m } = await mockRex((c) => {
    // One socket read: snapshot, Rex's resize, and output the program wrote before the screen is read.
    c.socket.write(Buffer.concat([frame(2, EMPTY_SNAPSHOT.subarray(0, 12)), frame(2, Buffer.concat([EMPTY_SNAPSHOT.subarray(12), Buffer.from(m({ type: 'resize', cols: 80, rows: 24 }) + 'old;', 'latin1')])), frame(2, Buffer.from('older;'))]))
    setTimeout(() => c.send(2, Buffer.from('new;')), 10) // while the screen is being read
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  const log = []
  term.on('message', (msg) => log.push('<' + msg.type + '>'))
  term.on('data', (b) => log.push(b.toString('latin1')))
  await sleep(120)
  assert.strictEqual(log.join(''), '<resize>\x1bcSCREENnew;')
  link.close()
  srv.close()
})

test('terminal: dispose() inside a snapshot or data handler ends the events there', async () => {
  for (const where of ['snapshot', 'data']) {
    const { srv } = await mockRex((c) => {
      c.send(2, EMPTY_SNAPSHOT)
      // Sent while the screen is being read, so held and replayed after the paint.
      setTimeout(() => ['held-1;', 'held-2;', 'held-3;'].forEach((s) => c.send(2, Buffer.from(s))), 10)
    })
    const link = await connect({ socketPath: srv.sock })
    const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
    const got = []
    term.on('snapshot', () => {
      got.push('snapshot')
      if (where === 'snapshot') term.dispose()
    })
    term.on('data', (b) => {
      got.push(b.toString('latin1'))
      if (where === 'data' && got.length === 3) term.dispose()
    })
    term.on('close', (info) => got.push('close:' + info.reason))
    await sleep(250)
    assert.deepStrictEqual(got, where === 'snapshot' ? ['snapshot', 'close:disposed'] : ['snapshot', '\x1bcSCREEN', 'held-1;', 'close:disposed'])
    link.close()
    srv.close()
  }
})

test('terminal: a repaint re-sends the escape sequence the emulator was in the middle of', async () => {
  let stream
  const { srv } = await mockRex((c) => {
    stream = c
    c.send(2, EMPTY_SNAPSHOT)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  const log = []
  term.on('snapshot', (i) => log.push('<' + i.reason + '>'))
  term.on('data', (b) => log.push(b.toString('latin1')))
  await sleep(100)
  stream.send(2, Buffer.from('abc\x1b[38;2;1', 'latin1')) // ends inside a CSI
  await sleep(30)
  const repainted = term.refresh()
  stream.send(2, Buffer.from(';2;3mcoloured', 'latin1')) // arrives while the screen is being read
  await repainted
  await sleep(250)
  assert.strictEqual(log.join(''), '<open>\x1bcSCREENabc\x1b[38;2;1<refresh>\x1bcSCREEN\x1b[38;2;1;2;3mcoloured<verify>\x1bcSCREEN')
  link.close()
  srv.close()
})

test('terminal: painted on the alternate screen, painted again when the program leaves it', async () => {
  let stream
  let formats = 0
  const { srv } = await mockRex(
    (c) => {
      stream = c
      c.send(2, EMPTY_SNAPSHOT)
    },
    {
      onRequest: (msg, reply) => {
        if (msg.method !== 'block.method' || msg.payload.method !== 'format') return false
        reply({ content: formats++ === 0 ? '\x1b[?1049h\x1b[HEDITOR' : 'PRIMARY AND SCROLLBACK', eof: true })
        return true
      },
    },
  )
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  const log = []
  term.on('snapshot', (i) => log.push('<' + i.reason + '>'))
  term.on('data', (b) => log.push(b.toString('latin1')))
  await sleep(80)
  stream.send(2, Buffer.from('redraw\x1b[?10', 'latin1'))
  stream.send(2, Buffer.from('49lprompt$ ', 'latin1'))
  await sleep(80)
  stream.send(2, Buffer.from('\x1b[?1049hagain\x1b[?1049l', 'latin1')) // the primary screen is known now: no more repaints
  await sleep(80)
  assert.strictEqual(log.join(''), '<open>\x1bc\x1b[?1049h\x1b[HEDITORredraw\x1b[?1049lprompt$ <screen>\x1bcPRIMARY AND SCROLLBACK\x1b[?1049hagain\x1b[?1049l')
  link.close()
  srv.close()
})

test('terminal: a stream that never pauses is painted once, not reset again and again', async () => {
  let timer
  const { srv } = await mockRex((c) => {
    c.send(2, EMPTY_SNAPSHOT)
    let n = 0
    timer = setInterval(() => c.send(2, Buffer.from(`line ${n++}\r\n`)), 20)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  const reasons = []
  let text = ''
  term.on('snapshot', (i) => reasons.push(i.reason))
  term.on('data', (b) => (text += b.toString('latin1')))
  await sleep(3400) // past the window in which a quiet moment would have been used to repaint
  clearInterval(timer)
  await sleep(400)
  assert.deepStrictEqual(reasons, ['open'])
  const lines = [...text.matchAll(/line (\d+)\r\n/g)].map((x) => Number(x[1]))
  assert.ok(lines.length > 100 && lines.every((v, k) => v === k), 'every line of output arrived once, in order')
  link.close()
  srv.close()
})

test('input filter: what a person typed is told apart from what the emulator sends by itself', () => {
  const notTyped = ['', '\x1b[7;9R', '\x1b[?1;2c\x1b[>0;276;0c', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', '\x1b[I', '\x1b[O', '\x1b[I\x1b[O', '\x1b[<0;10;5M', '\x1b[<35;120;40m', '\x1b[M !!', '\x1b[?2026;2$y\x1b[I']
  for (const t of notTyped) assert.strictEqual(isUserInput(t), false, JSON.stringify(t))
  const typed = ['a', '\r', '\x03', '\x1b', '\x1b[A', '\x1bOA', '\x1b[1;5R', '\x1b[3~', '\x1b[200~pasted\x1b[201~', '\x1b[7;9Rx', '\x1b[Ia', '\x1bb', '\x1b[<0;10', '\x1b[97;5u']
  for (const t of typed) assert.strictEqual(isUserInput(t), true, JSON.stringify(t))
})

test('input: replies from the emulator are not typed; a large paste is cut to fit the message limit', async () => {
  const { srv, state } = await mockRex((c) => c.send(2, EMPTY_SNAPSHOT), { limit: 70000 })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 'session:1', blockId: 'block:1', own: false })
  await sleep(60)
  const typed = ['ls\r', '\x1b[7;9R', '\x1b[A', '\x1b[?1;2c\x1b]11;rgb:0000/0000/0000\x1b\\', 'x\x1b[0ny', '\x1b[1;5R', '\x1b[200~paste \x1b[6n \x1b[0n kept', ' whole \x1b[5;5R\x1b[20', '1~\x1b[5;5R', 'end']
  for (const t of typed) term.write(t)
  await sleep(150)
  assert.strictEqual(state.writes.join(''), 'ls\r\x1b[Axy\x1b[1;5R\x1b[200~paste \x1b[6n \x1b[0n kept whole \x1b[5;5R\x1b[201~end')
  // 150,000 characters, a third of them control characters (6 bytes each in JSON), one surrogate pair at every cut-prone spot.
  state.writes.length = 0
  state.sent.length = 0
  let paste = ''
  for (let i = 0; i < 30000; i++) paste += i % 3 === 0 ? '\x01\x02\x03😀' : 'abcd\n'
  term.write(paste.slice(0, 50001))
  term.write(paste.slice(50001))
  await sleep(600)
  assert.strictEqual(state.writes.join(''), paste)
  assert.ok(state.writes.length > 3 && Math.max(...state.sent) <= 70000, `largest request ${Math.max(...state.sent)}`)
  assert.ok(state.writes.every((w) => !/[\ud800-\udbff]$/.test(w)), 'no piece ends in half a surrogate pair')
  assert.strictEqual(link.closed, false)
  link.close()
  srv.close()
})

test('terminal: resize ignores sizes that are not numbers of at least 1', async () => {
  const { srv, state } = await mockRex((c) => c.send(2, EMPTY_SNAPSHOT))
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', cols: undefined, rows: 0, own: true })
  assert.ok(!names(state).includes('block.method:resize'), 'no size, no resize on open')
  await term.resize(0, 0)
  await term.resize(NaN, undefined)
  await term.resize(undefined, 24)
  await term.resize(80, -3)
  assert.ok(!names(state).includes('block.method:resize'))
  await term.resize('90', 25.7)
  assert.deepStrictEqual(state.requests.filter((r) => r.payload.method === 'resize').map((r) => r.payload.args), [{ columns: 90, rows: 25 }])
  link.close()
  srv.close()
})

test('terminal: a failed open gives the block back; one terminal per block; reopening after dispose waits', async () => {
  let reject = 3
  const { srv, state } = await mockRex(null, {
    onRequest: (msg, reply) => {
      if (msg.method === 'block.method' && msg.payload.method === 'size') return reply({ columns: 70, rows: 20, owner: null }), true
      return false
    },
    onData: (c, welcome, n) => {
      c.onFrame = (f) => {
        if (f.opcode !== 8) return
        c.send(8, f.payload)
        c.socket.end()
      }
      if (reject) {
        c.send(2, Buffer.from([0x82, reject]))
        return c.send(8, Buffer.concat([Buffer.from([0x03, 0xf0]), Buffer.from('data handshake rejected')]))
      }
      c.send(2, welcome)
      c.send(2, EMPTY_SNAPSHOT)
    },
  })
  const link = await connect({ socketPath: srv.sock })
  // 1. The stream is refused after the block was taken and resized: both are undone before the rejection.
  await assert.rejects(link.openTerminal({ sessionId: 's', blockId: 'b', cols: 61, rows: 17, own: true }), (e) => e.code === 'REX_DATA_REJECTED' && e.rejectReason === 3)
  assert.deepStrictEqual(names(state), ['session.attach', 'block.method:size', 'session.own_block', 'block.method:resize', 'data.connect', 'block.method:resize', 'session.disown_block'])
  assert.deepStrictEqual(state.requests[5].payload.args, { columns: 70, rows: 20 })
  // 2. Reason 2 (the server still holds a stream this client closed) is retried with a new ticket.
  reject = 2
  setTimeout(() => (reject = 0), 50)
  state.requests.length = 0
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', cols: 61, rows: 17, own: true })
  assert.ok(names(state).filter((x) => x === 'data.connect').length >= 2)
  assert.ok(!names(state).includes('session.disown_block'))
  // 3. A second terminal on the same block is refused without a single request.
  state.requests.length = 0
  await assert.rejects(link.openTerminal({ sessionId: 's', blockId: 'b', cols: 10, rows: 10, own: true }), (e) => e.code === 'REX_DATA_REJECTED' && e.rejectReason === 2)
  assert.deepStrictEqual(names(state), [])
  // 4. dispose() then open at once: the new stream is requested only after the old one is gone and disowned.
  const order = []
  state.datas[state.datas.length - 1].socket.on('close', () => order.push('old stream closed'))
  term.dispose()
  const again = await link.openTerminal({ sessionId: 's', blockId: 'b', cols: 61, rows: 17, own: false })
  order.push('reopened')
  assert.deepStrictEqual(order, ['old stream closed', 'reopened'])
  // a viewer with a size says so before its stream opens, so the stream's first size message already reflects it
  assert.deepStrictEqual(names(state), ['session.disown_block', 'block.method:resize', 'data.connect'])
  again.dispose()
  link.close()
  srv.close()
})

test('terminal: taking a block, and a take that is answered only after dispose()', async () => {
  let answerTake = null
  let hold = false
  const { srv, state } = await mockRex((c) => c.send(2, EMPTY_SNAPSHOT), {
    onRequest: (msg, reply) => {
      if (msg.method !== 'session.own_block' || !hold) return false
      answerTake = () => reply({})
      return true
    },
  })
  const link = await connect({ socketPath: srv.sock })
  const open = async (opts) => {
    const term = await link.openTerminal({ sessionId: 's', blockId: 'b', ...opts })
    // the mock's stream answers a close, so that the next open on this block does not wait for it
    state.data.onFrame = (f) => {
      if (f.opcode !== 8) return
      state.data.send(8, f.payload)
      state.data.socket.end()
    }
    await sleep(60) // painted
    state.requests.length = 0
    return term
  }
  const taken = async () => {
    await waitFor(() => !!answerTake)
    const answer = answerTake
    answerTake = null
    return answer
  }

  // 1. A viewer takes the block: the take, then the size it asked for. From then on dispose() gives the block up.
  let term = await open({ cols: 80, rows: 24, own: false })
  await term.takeOwnership()
  assert.deepStrictEqual(names(state), ['session.own_block', 'block.method:resize'])
  assert.strictEqual(term.own, true)
  term.dispose()
  await waitFor(() => names(state).includes('session.disown_block'))

  // 2. dispose() while the take is on its way: nothing is given up then, because nothing is owned yet.
  //    When the take is answered the terminal is closed, so the block is given up and no size is sent.
  term = await open({ cols: 80, rows: 24, own: false })
  hold = true
  let taking = term.takeOwnership()
  let answer = await taken()
  term.dispose()
  await sleep(30)
  assert.deepStrictEqual(names(state), ['session.own_block'], 'not the owner yet: dispose() gives nothing up')
  answer()
  await taking
  await waitFor(() => names(state).includes('session.disown_block'))
  await sleep(30)
  assert.deepStrictEqual(names(state), ['session.own_block', 'session.disown_block'], 'given up once the take was answered, and not resized')
  assert.strictEqual(term.own, false)

  // 3. The same, but a terminal opened on the block since then means to own it: the late answer must not give its block away.
  hold = false
  term = await open({ cols: 80, rows: 24, own: false })
  hold = true
  taking = term.takeOwnership()
  answer = await taken()
  term.dispose()
  hold = false
  const owner = await link.openTerminal({ sessionId: 's', blockId: 'b', cols: 80, rows: 24, own: true })
  state.requests.length = 0
  answer()
  await taking
  await sleep(50)
  assert.ok(!names(state).includes('session.disown_block'), 'the block is the new terminal\'s')

  // 4. A stream that dropped while the take was on its way keeps the block: the consumer opens it again.
  owner._close({ reason: 'connection_lost' })
  term = await open({ cols: 80, rows: 24, own: false })
  hold = true
  taking = term.takeOwnership()
  answer = await taken()
  term._close({ reason: 'connection_lost' })
  answer()
  await taking
  await sleep(50)
  assert.deepStrictEqual(names(state), ['session.own_block'])
  link.close()
  srv.close()
})

test('terminal: a REJECT fails openTerminal; dispose closes with 1000 and disowns', async () => {
  const { srv, state } = await mockRex((c) => c.send(2, EMPTY_SNAPSHOT))
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 'session:1', blockId: 'block:1', cols: 80, rows: 24, own: true })
  const closed = new Promise((r) => term.on('close', r))
  state.data.onFrame = (f) => {
    if (f.opcode === 8) {
      state.dataClose = f.payload.readUInt16BE(0)
      state.data.send(8, f.payload)
      state.data.socket.end()
    }
  }
  await sleep(80)
  term.dispose()
  assert.deepStrictEqual(await closed, { reason: 'disposed' })
  await sleep(50)
  assert.strictEqual(state.dataClose, 1000)
  assert.ok(state.requests.some((r) => r.method === 'session.disown_block'))
  term.write('ignored after dispose')
  await term.resize(1, 1)
  link.close()
  srv.close()

  const rejecting = await mockServer((c) => {
    if (c.path === '/api/control') {
      c.onFrame = (f) => {
        if (f.opcode !== 1) return
        const m = JSON.parse(f.payload.toString())
        if (m.type === 'hello') return c.send(1, JSON.stringify({ type: 'welcome', protocol: 'rex.control.v1', limits: {}, api_revision: 31 }))
        c.send(1, JSON.stringify({ type: 'response', id: m.id, seq: 0, payload: m.method === 'data.connect' ? { ticket: 'AAECAwQFBgcICQoLDA0ODw', expires_in_ms: 1 } : {} }))
      }
    } else {
      c.onFrame = (f) => {
        if (f.opcode === 2) {
          c.send(2, Buffer.from([0x82, 0x01]))
          c.send(8, Buffer.concat([Buffer.from([0x03, 0xf0]), Buffer.from('data handshake rejected')]))
        } else if (f.opcode === 8) c.socket.end()
      }
    }
  })
  const link2 = await connect({ socketPath: rejecting.sock })
  await assert.rejects(link2.openTerminal({ sessionId: 's', blockId: 'b', cols: 1, rows: 1, own: false }), (e) => e.code === 'REX_DATA_REJECTED' && e.rejectReason === 1)
  link2.close()
  rejecting.close()
})

// --- pause and resume, flow control, the limited paint --------------------------------------

/** Send `count` numbered chunks of `size` bytes on a mock stream, one every `gapMs`. Returns a function that stops it. */
function sendChunks(conn, count, size, gapMs) {
  let n = 0
  const timer = setInterval(() => {
    if (n >= count) return clearInterval(timer)
    conn.send(2, Buffer.from(`<${String(n++).padStart(6, '0')}>`.padEnd(size, '.')))
  }, gapMs)
  return () => clearInterval(timer)
}

/** The numbers of the chunks in `text`, as sendChunks() sent them. */
const chunkNumbers = (text) => [...text.matchAll(/<(\d{6})>/g)].map((m) => Number(m[1]))
const inOrder = (numbers, count) => numbers.length === count && numbers.every((v, k) => v === k)

/**
 * Stands in for the consumer's emulator: keeps what 'data' brings and answers the acknowledgement
 * queries through term.write(), one turn later as a real one would. With `auto` off the queries
 * wait in `asked` until answer() is called.
 */
function emulator(term) {
  const E = { text: '', auto: true, asked: [], log: [] }
  term.on('snapshot', (i) => E.log.push('<' + i.reason + '>'))
  term.on('flow', (i) => E.log.push('{' + i.state + (i.why ? ':' + i.why : '') + '}'))
  term.on('message', (m) => E.log.push('(' + m.type + ')'))
  term.on('data', (b) => {
    const text = b.toString('latin1')
    E.text += text
    E.log.push(text)
    for (const m of text.matchAll(/\x1b\[\?(\d+)\$p/g)) {
      if (E.auto) setImmediate(() => term.write(`\x1b[?${m[1]};0$y`))
      else E.asked.push(m[1])
    }
  })
  /** Answer the queries asked so far: all of them, or only the newest (an answer covers the earlier ones). */
  E.answer = (only) => {
    const asked = E.asked.splice(0)
    for (const n of only === 'newest' ? asked.slice(-1) : asked) term.write(`\x1b[?${n};0$y`)
    return asked.length
  }
  /** `text` without the queries and the paints. */
  E.plain = () => E.text.replace(/\x1b\[\?\d+\$p/g, '').split('\x1bcSCREEN').join('')
  return E
}

const QUERY = /\x1b\[\?(\d+)\$p/g
const waitUntil = async (what, ms, cond) => {
  const until = Date.now() + ms
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for: ${what}`)
    await sleep(5)
  }
}

/**
 * The first paint has reached the emulator and, if it answers by itself, its first answer has been taken. The
 * flow tests start from there. A fixed wait alone is not enough for that on a slow machine, and before the
 * first answer nothing is held or paced.
 */
const settled = async (term, E) => {
  await waitUntil('the first paint and its query', 5000, () => /\x1b\[\?\d+\$p/.test(E.text))
  if (E.auto) await waitUntil("the emulator's first answer", 5000, () => term.flow.proven)
}

test('stream: pause() stops the reading and resume() carries on where it stopped, with nothing lost', async () => {
  let stream
  const { srv, m } = await mockRex((c) => {
    stream = c
    c.send(2, EMPTY_SNAPSHOT)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  const got = []
  let text = ''
  term.on('data', (b) => (text += b.toString('latin1')))
  term.on('message', (msg) => got.push(msg.type))
  await sleep(80)
  sendChunks(stream, 150, 4000, 2)
  await sleep(60)
  term.pause()
  assert.strictEqual(term.paused, true)
  await sleep(30) // what was read already has been handed over by now
  const during = chunkNumbers(text).length
  stream.send(2, Buffer.from(m({ type: 'resize', cols: 90, rows: 30 }), 'latin1'))
  await sleep(250)
  assert.ok(during > 0 && during < 150, `some chunks arrived before the pause (${during})`)
  assert.strictEqual(chunkNumbers(text).length, during, 'nothing arrives while paused')
  assert.deepStrictEqual(got, [], "Rex's own messages wait as well")
  term.pause() // a second pause changes nothing
  term.resume()
  assert.strictEqual(term.paused, false)
  await waitUntil('the rest of the stream', 3000, () => chunkNumbers(text).length === 150 && got.length === 1)
  assert.ok(inOrder(chunkNumbers(text), 150), 'every chunk arrived once, in order')
  assert.strictEqual(text.split('\x1bcSCREEN').join('').length, 150 * 4000, 'and every byte')
  assert.deepStrictEqual(got, ['resize'])
  link.close()
  srv.close()
})

test('keepalive: a paused stream is not given up, and is watched again once it is read', async () => {
  const { srv, state } = await mockRex((c) => c.send(2, EMPTY_SNAPSHOT))
  srv.control.pong = true
  const link = await connect({ socketPath: srv.sock, keepaliveMs: 100, keepaliveTimeoutMs: 80 })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  let closed = null
  term.on('close', (info) => (closed = info))
  await sleep(250)
  const pingsBefore = state.data.frames.filter((f) => f.opcode === 9).length
  assert.ok(pingsBefore >= 1 && !term.closed, 'pinged and open before the pause')
  term.pause()
  await sleep(700) // seven keepalive periods in which no pong can be read
  assert.strictEqual(term.closed, false, 'not reading is not taken for a dead server')
  assert.ok(state.data.frames.filter((f) => f.opcode === 9).length <= pingsBefore + 1, 'and it is not pinged meanwhile')
  assert.strictEqual(link.closed, false)
  term.resume()
  await sleep(350)
  assert.strictEqual(term.closed, false, 'read again, and the answered pings keep it open')
  assert.ok(state.data.frames.filter((f) => f.opcode === 9).length > pingsBefore + 1, 'pinged again after resume()')
  // A stream that really stops answering is still noticed, but only while it is being read.
  term.pause()
  srv.control.pong = (c) => c.path === '/api/control'
  await sleep(500)
  assert.strictEqual(term.closed, false)
  term.resume()
  await waitUntil('the frozen stream to be given up', 2000, () => closed !== null)
  assert.deepStrictEqual([closed.reason, closed.error.code], ['connection_lost', 'REX_UNRESPONSIVE'])
  assert.strictEqual(link.closed, false)
  link.close()
  srv.close()
})

test('stream: dispose() and a block that closes while paused', async () => {
  let stream
  const { srv, state } = await mockRex((c) => {
    stream = c
    c.send(2, EMPTY_SNAPSHOT)
    c.onFrame = (f) => {
      if (f.opcode !== 8) return
      state.closeCodes = (state.closeCodes || []).concat(f.payload.readUInt16BE(0))
      c.send(8, f.payload)
      c.socket.end()
    }
  })
  const link = await connect({ socketPath: srv.sock })
  // 1. dispose() while paused: the close handshake still completes at once, and the block can be opened again.
  let term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  await sleep(60)
  term.pause()
  stream.send(2, Buffer.alloc(200000, 0x61))
  const t0 = Date.now()
  const closed = new Promise((r) => term.on('close', r))
  term.dispose()
  assert.deepStrictEqual(await closed, { reason: 'disposed' })
  term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  assert.ok(Date.now() - t0 < 1000, `reopened ${Date.now() - t0} ms after dispose(), without waiting for the close timer`)
  assert.deepStrictEqual(state.closeCodes, [1000])
  // 2. The block closes in Rex while the stream is paused: reported as soon as it is read again.
  let info = null
  let text = ''
  term.on('data', (b) => (text += b.toString('latin1')))
  term.on('close', (i) => (info = i))
  await sleep(60)
  term.pause()
  stream.send(2, Buffer.from('last words'))
  stream.send(8, Buffer.concat([Buffer.from([0x0f, 0xa0]), Buffer.from('block closed')]))
  await sleep(150)
  assert.strictEqual(info, null, 'not seen while paused')
  term.resume()
  await waitUntil('the close', 2000, () => info !== null)
  assert.deepStrictEqual(info, { reason: 'block_closed', code: 4000, wsReason: 'block closed' })
  assert.ok(text.endsWith('last words'), 'what came before the close is still delivered')
  term.resume() // after the close: nothing happens
  link.close()
  srv.close()
})

test('flow: a query goes where it changes nothing, inside a piece of output if need be', async () => {
  let stream
  const { srv } = await mockRex((c) => {
    stream = c
    c.send(2, EMPTY_SNAPSHOT)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false, flow: { every: 1000 } })
  const E = emulator(term)
  await sleep(100)
  await settled(term, E)
  const L = (text) => Buffer.from(text, 'utf8').toString('latin1') // as E.text has it
  const q = (n) => `\x1b[?${2000000 + n}$p`
  let n = 0 // queries so far, the one after the paint included
  let seen = E.text.length
  /** Send pieces (each its own message) and return what reached the emulator for them. */
  const sent = async (...pieces) => {
    for (const p of pieces) stream.send(2, Buffer.from(p, 'utf8'))
    await sleep(25)
    const got = E.text.slice(seen)
    seen = E.text.length
    return got
  }
  const fill = 'x'.repeat(997) + '\r\n ' // 1,000 bytes: the next piece is due a query
  assert.strictEqual(E.text, '\x1bcSCREEN' + q(n++))
  // At the end of a line: after the line feed.
  assert.strictEqual(await sent('a'.repeat(600)), 'a'.repeat(600), 'none before 1,000 bytes')
  assert.strictEqual(await sent('b'.repeat(398) + '\r\n'), 'b'.repeat(398) + '\r\n' + q(n++))
  // A piece that ends in a character an accent may follow (it comes with the next piece): before that character.
  assert.strictEqual(await sent(fill + 'cafe', '\u0301 au lait'), fill + 'caf' + q(n++) + 'e' + L('\u0301 au lait'))
  // The same for a character that the next piece repeats (CSI 9 b, as ncurses draws a run).
  assert.strictEqual(await sent(fill + '+-', '\x1b[9b+'), fill + '+' + q(n++) + '-\x1b[9b+')
  // A piece that ends inside an escape sequence, or inside a character: in the text before it.
  assert.strictEqual(await sent(fill + 'ab\x1b[38;2;1', ';2;3mc'), fill + 'a' + q(n++) + 'b\x1b[38;2;1;2;3mc')
  const han = Buffer.from('漢')
  stream.send(2, Buffer.concat([Buffer.from(fill + 'ab'), han.subarray(0, 2)]))
  assert.strictEqual(await sent(), fill + 'a' + q(n++) + 'b' + han.subarray(0, 2).toString('latin1'))
  stream.send(2, han.subarray(2))
  assert.strictEqual(await sent(), han.subarray(2).toString('latin1'))
  // Colour for every cell and no ASCII between: after the last whole sequence.
  const cell = '\x1b[38;5;196m▀'
  assert.strictEqual(await sent(cell.repeat(100) + '\x1b[38;5;2'), L(cell.repeat(99)) + '\x1b[38;5;196m' + q(n++) + L('▀') + '\x1b[38;5;2')
  await sent('m\r\n')
  // No place at all: inside one long string, and in text with nothing but characters beyond ASCII. The query waits.
  const image = '\x1b]1337;File=inline=1:' + 'QUJD'.repeat(500)
  assert.strictEqual(await sent(image, 'QUJD'.repeat(500)), image + 'QUJD'.repeat(500), 'none inside the string, however long it is')
  assert.strictEqual(await sent('QUJD\x07กิน'), 'QUJD\x07' + q(n++) + L('กิน'), 'but straight after it')
  assert.strictEqual(await sent('ข้าว'.repeat(100)), L('ข้าว'.repeat(100)))
  assert.strictEqual(await sent('ก'.repeat(300) + ' น้ำ'), L('ก'.repeat(300)) + q(n++) + L(' น้ำ'))
  assert.strictEqual(E.text.match(QUERY).length, n)
  assert.deepStrictEqual([n, term.flow.marks, term.flow.acks, term.flow.holds, term.flow.drops], [9, 9, 9, 0, 0])
  link.close()
  srv.close()
})

test('flow: the answers are taken out of the input', async () => {
  let stream
  const { srv, state } = await mockRex((c) => {
    stream = c
    c.send(2, EMPTY_SNAPSHOT)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false, flow: { every: 1000 } })
  const E = emulator(term)
  E.auto = false
  await sleep(100)
  await settled(term, E)
  // The paint is followed by a query straight away: the first answer shows that the emulator answers at all.
  assert.strictEqual(E.text, '\x1bcSCREEN\x1b[?2000000$p')
  assert.deepStrictEqual([term.flow.proven, term.flow.unacked, term.flow.open], [false, E.text.length, 1])
  stream.send(2, Buffer.from('a'.repeat(998) + '\r\n'))
  await sleep(20)
  assert.strictEqual(E.text, '\x1bcSCREEN\x1b[?2000000$p' + 'a'.repeat(998) + '\r\n\x1b[?2000001$p')
  stream.send(2, Buffer.from('e'.repeat(999)))
  await sleep(20)
  assert.strictEqual(E.text.match(QUERY).length, 2, 'and not before another 1,000 bytes')
  const before = term.flow.unacked
  // Answers come back as input, mixed with typing, with replies to a program's own queries, and with
  // an answer to a query that is not open (a number of ours that was answered before, or never asked).
  term.write('ty\x1b[?2000001;0$ype')
  term.write('\x1b[?2026;2$y')
  term.write('\x1b[?2000777;0$y')
  term.write('d\r')
  await sleep(60)
  assert.strictEqual(state.writes.join(''), 'typed\r', 'only what was typed reaches the program')
  assert.deepStrictEqual([term.flow.proven, term.flow.unacked, term.flow.open, term.flow.acks], [true, 999, 0, 1], 'one answer acknowledges the earlier query as well')
  assert.ok(before > 2000)
  // Only an answer to a query that is open is taken. Pasted text that looks like one stays in the paste
  // (the reply filter leaves a paste alone), unless that very query is open at that moment.
  term.write('\x1b[200~x\x1b[?2000001;0$y\x1b[5n\x1b[201~')
  stream.send(2, Buffer.from('\n'))
  await sleep(60)
  assert.strictEqual(E.text.match(QUERY).length, 3)
  term.write('\x1b[200~\x1b[?2000002;0$yz\x1b[201~')
  await sleep(60)
  assert.strictEqual(state.writes.join(''), 'typed\r\x1b[200~x\x1b[?2000001;0$y\x1b[5n\x1b[201~\x1b[200~z\x1b[201~')
  assert.strictEqual(term.flow.unacked, 0)
  assert.deepStrictEqual([term.flow.holds, term.flow.drops, term.paused], [0, 0, false])
  link.close()
  srv.close()
})

test('flow: the stream is held above the high-water mark and read again below the low one; typing is not held', async () => {
  let stream
  const { srv, state } = await mockRex((c) => {
    stream = c
    c.send(2, EMPTY_SNAPSHOT)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: true })
  term.setFlow({ every: 4000, high: 40000, low: 12000, stallMs: 5000 })
  const E = emulator(term)
  await sleep(100)
  assert.strictEqual(term.flow.proven, true)
  E.auto = false // from here on the emulator falls behind
  sendChunks(stream, 300, 4000, 1)
  await waitUntil('the stream to be held', 3000, () => term.paused)
  await sleep(100)
  const held = chunkNumbers(E.text).length
  assert.ok(held >= 10 && held <= 10 + 17, `held after ${held} chunks: the mark plus what one socket read brings (at most 64 KiB)`)
  assert.strictEqual(term.flow.state, 'holding')
  assert.ok(term.flow.unacked > 40000 && term.flow.unacked <= 40000 + 70000, `unacknowledged: ${term.flow.unacked}`)
  term.write('\x03') // Ctrl-C goes out on the control connection, which is not held
  await sleep(40)
  assert.deepStrictEqual(state.writes, ['\x03'])
  assert.strictEqual(chunkNumbers(E.text).length, held, 'nothing more is read while held')
  // The emulator works some of it off: not enough to read again, then enough.
  const asked = E.asked.splice(0)
  let answered = 0
  for (;;) {
    term.write(`\x1b[?${asked[answered++]};0$y`)
    if (term.flow.unacked < 12000) break
    assert.strictEqual(term.paused, true, `still held with ${term.flow.unacked} unacknowledged`)
  }
  assert.ok(answered >= 5 && !term.paused && term.flow.state === 'flowing', 'read again below the low-water mark')
  E.auto = true
  for (const n of asked.slice(answered)) term.write(`\x1b[?${n};0$y`)
  await waitUntil('the rest of the stream', 5000, () => chunkNumbers(E.text).length === 300)
  assert.ok(inOrder(chunkNumbers(E.text), 300), 'every chunk arrived once, in order')
  assert.strictEqual(E.plain().length, 300 * 4000, 'nothing was dropped')
  const f = term.flow
  assert.ok(f.holds >= 1 && f.stalls === 0 && f.drops === 0 && f.droppedBytes === 0, JSON.stringify(f))
  assert.ok(f.peak <= 40000 + 70000, `the most that was ever unacknowledged: ${f.peak}`)
  assert.ok(!E.log.some((e) => e.startsWith('{')), 'no flow event for an emulator that keeps up')
  // dispose() while the stream is held: it ends there, and the hold's timer is gone with it.
  E.auto = false
  term._flow.gapMs = 100
  sendChunks(stream, 300, 4000, 1)
  await waitUntil('the stream to be held again', 3000, () => term.paused && term.flow.state === 'holding')
  const events = E.log.length
  term.dispose()
  assert.deepStrictEqual([term.closed, term.paused, term._flow.holdTimer], [true, false, null])
  await sleep(300) // longer than a hold goes without an answer
  assert.deepStrictEqual([E.log.length, term.flow.state, term.flow.stalls, term.flow.drops], [events, 'holding', 0, 0], 'nothing is written or judged after dispose()')
  link.close()
  srv.close()
})

test('flow: an emulator that does not keep up is not waited for: output is dropped, and the screen painted again when it has caught up', async () => {
  let stream
  let formats = 0
  const { srv, state, m } = await mockRex(
    (c) => {
      stream = c
      c.send(2, EMPTY_SNAPSHOT)
    },
    {
      onRequest: (msg, reply) => {
        if (msg.method !== 'block.method' || msg.payload.method !== 'format') return false
        formats++
        setTimeout(() => reply({ content: 'SCREEN', total: 6, eof: true }), 20)
        return true
      },
    },
  )
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: true, flow: { every: 4000, high: 40000, low: 12000, gapMs: 150, stallMs: 5000, redrawMs: 0, probeMs: 120, notice: '[skipping]' } })
  const E = emulator(term)
  await sleep(100)
  await settled(term, E)
  E.auto = false
  const stop = sendChunks(stream, 100000, 2000, 4) // a program that does not stop printing
  await waitUntil('the stream to be held', 3000, () => term.paused)
  const heldAt = Date.now()
  await waitUntil('holding to be given up', 3000, () => !term.paused)
  assert.ok(Date.now() - heldAt >= 100 && Date.now() - heldAt < 1500, `held for ${Date.now() - heldAt} ms: about gapMs, in which no acknowledgement came`)
  assert.strictEqual(term.flow.state, 'dropping')
  assert.ok(/\[skipping\]\x1b\[\?\d+\$p$/.test(E.text), 'the notice is written once, followed by a query')
  const shown = E.text.length
  // While output is dropped Rex's own messages still arrive, and so does typing.
  stream.send(2, Buffer.from(m({ type: 'resize', cols: 77, rows: 20, owner: 'client:other' }) + m({ type: 'theme', background: '202020' }), 'latin1'))
  term.write('q')
  await sleep(300)
  assert.deepStrictEqual([term.size.cols, term.theme.background], [77, '202020'])
  assert.deepStrictEqual(state.writes, ['q'])
  assert.ok(term.flow.droppedBytes > 40000, `dropped so far: ${term.flow.droppedBytes}`)
  // Nothing but a repeated query goes to the emulator meanwhile (in case an answer went missing).
  const since = E.text.slice(shown)
  assert.ok(since.length > 0 && since.replace(QUERY, '') === '', `only queries after the notice: ${JSON.stringify(since.slice(0, 60))}`)
  assert.strictEqual(formats, 1, 'no repaint while the emulator is behind')
  // The answer to the query that followed the notice is lost; a later one is answered: the emulator has caught up.
  assert.ok(E.asked.length >= 3)
  E.auto = true // from the repaint on it keeps up
  E.answer('newest')
  await waitUntil('the repaint', 3000, () => term.flow.state === 'flowing' && E.log.includes('<refresh>'))
  assert.ok(formats >= 2)
  await sleep(100)
  const log = E.log.join('')
  assert.ok(/\{dropping:stalled\}/.test(log) && /\{flowing\}<refresh>\x1bcSCREEN\x1b\[\?\d+\$p<\d{6}>/.test(log), 'dropping, then caught up, the paint, a query, and the output that follows the paint')
  assert.deepStrictEqual(E.log.filter((e) => e === '(resize)' || e === '(theme)'), ['(resize)', '(theme)'])
  const after = chunkNumbers(log.slice(log.indexOf('<refresh>')))
  assert.ok(after.length > 10 && after.every((v, k) => k === 0 || v === after[k - 1] + 1), 'after the paint the stream is handed on again without a gap')
  const before = chunkNumbers(log.slice(0, log.indexOf('{dropping')))
  assert.ok(after[0] > before[before.length - 1] + 20, 'what came in between was dropped')
  const f = term.flow
  assert.deepStrictEqual([f.holds, f.stalls, f.drops, f.repaints], [1, 1, 1, 1])
  // It has not shown since that it keeps up, so the next backlog is dropped at once: the program is not held again.
  assert.strictEqual(f.slow, true)
  /** Let a backlog build up and be dropped, then have the emulator catch up after `pauseMs`. */
  const cycle = async (pauseMs) => {
    E.auto = false
    await waitUntil('output to be dropped again', 3000, () => term.flow.state === 'dropping')
    assert.strictEqual(term.paused, false, 'without holding first')
    await sleep(pauseMs)
    E.auto = true
    E.answer()
    await waitUntil('the repaint', 3000, () => term.flow.state !== 'dropping')
  }
  await cycle(0)
  assert.ok(E.log.includes('{dropping:slow}'))
  await cycle(0)
  await cycle(120) // caught up, but only after a pause: that does not count
  await cycle(0)
  await cycle(0)
  assert.deepStrictEqual([term.flow.slow, term.flow.holds, term.flow.stalls, term.flow.drops], [true, 1, 1, 6], 'still not held after two steady catch-ups')
  // Three times in a row its acknowledgements came without a pause: it keeps up again, and may be held.
  await cycle(0)
  assert.strictEqual(term.flow.slow, false)
  E.auto = false
  await waitUntil('a hold', 3000, () => term.paused)
  assert.deepStrictEqual([term.flow.holds, term.flow.drops, term.flow.state], [2, 7, 'holding'])
  // A hold also ends when it has lasted stallMs, however steadily the acknowledgements come.
  term._flow.stallMs = 300
  term._flow.holdStart = process.uptime() * 1000
  const t1 = Date.now()
  while (term.paused && Date.now() - t1 < 2000) {
    if (E.asked.length > 1) term.write(`\x1b[?${E.asked.shift()};0$y`) // one at a time, never down to the low-water mark
    await sleep(40)
  }
  assert.ok(Date.now() - t1 >= 250 && Date.now() - t1 < 1200, `held for ${Date.now() - t1} ms while answers kept coming`)
  assert.deepStrictEqual([term.flow.state, term.flow.stalls, term.flow.slow], ['dropping', 2, true])
  stop()
  // dispose() while output is dropped: the timers are gone and nothing fires later.
  const events = E.log.length
  term.dispose()
  await sleep(400)
  assert.deepStrictEqual([term.closed, term.paused, E.log.length], [true, false, events])
  link.close()
  srv.close()
})

test('flow: a viewer never stops the reading; an emulator that never answers is left as it was, unless it is known to answer; queries far apart', async () => {
  for (const what of ['viewer', 'silent', 'known', 'late', 'coarse']) {
    let stream
    const { srv } = await mockRex((c) => {
      stream = c
      c.send(2, EMPTY_SNAPSHOT)
    })
    const link = await connect({ socketPath: srv.sock })
    let owner = what !== 'viewer' && what !== 'late'
    // Bursts far smaller than the flood below, so that pacing would show wherever it applies.
    const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false, flow: { every: what === 'coarse' ? 1e9 : 4000, high: 40000, low: 12000, burst: 8000, burstMs: 5, stallMs: what === 'coarse' ? 5000 : 100, redrawMs: 0, proven: what === 'known', hold: () => owner } })
    const E = emulator(term)
    E.auto = what === 'viewer' || what === 'coarse'
    // Every time the reading of the stream is stopped, for whatever reason (a hold, or the pause between bursts).
    let pauses = 0
    const pause = term._pause
    term._pause = function (why) {
      pauses++
      return pause.call(this, why)
    }
    await sleep(100)
    await settled(term, E)
    if (what !== 'coarse') E.auto = false
    /** 1.6 MB at once, as a flood arrives: 400 messages in one write. */
    const flood = () => stream.socket.write(Buffer.concat(Array.from({ length: 400 }, (_, n) => frame(2, Buffer.from(`<${String(n).padStart(6, '0')}>`.padEnd(4000, '.'))))))
    if (what === 'viewer') {
      assert.strictEqual(term.flow.proven, true)
      flood()
      await waitUntil('output to be dropped', 3000, () => term.flow.state === 'dropping')
      assert.ok(E.log.includes('{dropping:viewer}'))
      assert.deepStrictEqual([term.flow.holds, pauses], [0, 0], 'dropped at once: never held, and not paced either')
      // The same tab once it owns the terminal: held.
      owner = true
      E.answer()
      await waitUntil('the repaint', 3000, () => term.flow.state !== 'dropping')
      const stop = sendChunks(stream, 400, 4000, 1)
      await waitUntil('a hold', 3000, () => term.flow.holds === 1)
      stop()
    } else if (what === 'silent') {
      flood()
      await waitUntil('all of it', 5000, () => chunkNumbers(E.text).length === 400)
      assert.ok(inOrder(chunkNumbers(E.text), 400), 'everything is handed on')
      const f = term.flow
      assert.deepStrictEqual([f.proven, f.holds, f.drops, pauses], [false, 0, 0, 0], 'the reading was never stopped, not even between bursts')
      assert.ok(f.unacked > 1600000 && f.open > 100, 'although far more than the high-water mark is unacknowledged')
    } else if (what === 'known') {
      // The consumer says this emulator answers (it did on an earlier stream of the same tab): held from the start.
      assert.deepStrictEqual([term.flow.proven, term.flow.acks], [true, 0])
      flood()
      await waitUntil('a hold', 3000, () => term.flow.holds === 1)
      assert.ok(pauses >= 1 && term.flow.acks === 0, 'before any answer on this stream')
      assert.ok(chunkNumbers(E.text).length < 400)
    } else if (what === 'late') {
      // The first answer comes after a flood has passed: what waits in the emulator by then is a backlog like any other.
      flood()
      await waitUntil('all of it', 5000, () => chunkNumbers(E.text).length === 400)
      assert.deepStrictEqual([term.flow.proven, term.flow.state, term.flow.drops], [false, 'flowing', 0])
      term.write(`\x1b[?${E.asked.shift()};0$y`) // the query that followed the paint
      assert.deepStrictEqual([term.flow.proven, term.flow.state], [true, 'dropping'])
      assert.ok(E.log.includes('{dropping:viewer}'))
      E.auto = true
      E.answer()
      await waitUntil('the repaint', 3000, () => term.flow.state === 'flowing' && E.log.includes('<refresh>'))
      assert.strictEqual(term.flow.repaints, 1)
    } else {
      // Queries are due only once the backlog is over the mark with none open. The stream is never held on
      // account of output it could not be asked about, and what waits stays bounded all the same.
      const stop = sendChunks(stream, 400, 4000, 1)
      await waitUntil('all of it', 5000, () => chunkNumbers(E.text).length === 400)
      stop()
      assert.ok(inOrder(chunkNumbers(E.text), 400))
      const f = term.flow
      assert.ok(f.marks >= 10 && f.stalls === 0 && f.drops === 0, JSON.stringify(f))
      assert.ok(f.peak <= 2 * 40000 + 70000, `peak ${f.peak}`)
    }
    link.close()
    srv.close()
  }
})

test('flow: a paint is no backlog, however large: it is not held back, dropped, or held against the emulator', async () => {
  let stream
  let formats = 0
  let owner = false
  const screen = '\x1b[?2004h\x1b[H' + ('x'.repeat(78) + '\r\n').repeat(1250) + 'end\x1b[5;5H' // 100 KB, two and a half times the mark below
  const { srv } = await mockRex(
    (c) => {
      stream = c
      c.send(2, EMPTY_SNAPSHOT)
    },
    {
      onRequest: (msg, reply) => {
        if (msg.method !== 'block.method' || msg.payload.method !== 'format') return false
        formats++
        setTimeout(() => reply({ content: screen, total: screen.length, eof: true }), 10)
        return true
      },
    },
  )
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false, flow: { every: 4000, high: 40000, low: 12000, gapMs: 100, stallMs: 600, redrawMs: 0, probeMs: 100, notice: '[skipping]', hold: () => owner } })
  const E = emulator(term)
  await waitUntil('the first answer', 3000, () => term.flow.proven)
  const quiet = async (what) => {
    const before = formats
    await sleep(350) // several rounds of dropping and repainting, if a paint set them off
    assert.deepStrictEqual([formats - before, term.flow.state, term.paused], [0, 'flowing', false], what)
  }
  // 1. A tab that only views the terminal: the paint is over the mark, and nothing follows from that.
  await term.refresh()
  await quiet('a viewer is not sent into dropping and repainting by its own paint')
  assert.deepStrictEqual([formats, term.flow.drops, term.flow.holds, E.text.includes('[skipping]')], [2, 0, 0, false])
  // Output that follows a paint is counted from the paint on...
  E.auto = false
  await term.refresh()
  stream.send(2, Buffer.from('y'.repeat(3998) + '\r\n'))
  await sleep(50)
  assert.deepStrictEqual([term.flow.state, term.flow.drops], ['flowing', 0], 'a little output behind an unacknowledged paint is no backlog either')
  // ...and is a backlog once there is more than the mark of it. The repaint that ends the dropping starts none.
  sendChunks(stream, 12, 4000, 1)
  await waitUntil('output to be dropped', 3000, () => term.flow.state === 'dropping')
  assert.ok(E.log.includes('{dropping:viewer}'))
  await sleep(50) // the rest of that output has arrived: none comes during the repaint, which would bring a second one
  E.auto = true
  E.answer()
  await waitUntil('the repaint', 3000, () => term.flow.state === 'flowing' && term.flow.repaints === 1)
  await quiet('the repaint is not a backlog')
  assert.strictEqual(term.flow.drops, 1)
  // 2. An owner whose emulator did not keep up lately: the same.
  owner = true
  term._flow.slow = true
  await term.refresh()
  await quiet('nor is a paint dropped for an emulator that has been slow')
  assert.strictEqual(term.flow.drops, 1)
  // 3. An owner, held because output followed a paint the emulator is still working through. No answer can
  // come during that, so the silence is not taken for a window that does not draw: only the length of the hold counts.
  term._flow.slow = false
  E.auto = false
  await term.refresh()
  sendChunks(stream, 15, 4000, 1)
  await waitUntil('the stream to be held', 3000, () => term.paused && term.flow.state === 'holding')
  const t0 = Date.now()
  await sleep(300) // three times gapMs
  assert.deepStrictEqual([term.flow.state, term.flow.stalls], ['holding', 0], 'still held: the paint has not been acknowledged')
  await waitUntil('holding to be given up', 3000, () => term.flow.state === 'dropping')
  assert.ok(Date.now() - t0 >= 450 && Date.now() - t0 < 1500, `held for ${Date.now() - t0} ms: stallMs`)
  assert.ok(E.log.includes('{dropping:stalled}'))
  link.close()
  srv.close()
})

test('flow: output that has no place for a query is no backlog while every query has been answered', async () => {
  for (const own of [true, false]) {
    let stream
    const { srv } = await mockRex((c) => {
      stream = c
      c.send(2, EMPTY_SNAPSHOT)
    })
    const link = await connect({ socketPath: srv.sock })
    const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own, flow: { every: 4000, high: 40000, low: 12000, gapMs: 100, stallMs: 600, redrawMs: 0, probeMs: 100, notice: '[skipping]', hold: own } })
    const E = emulator(term)
    await waitUntil('the first answer', 3000, () => term.flow.proven)
    const who = own ? 'owner' : 'viewer'
    /** Send `text` in messages of 4,000 bytes, one every millisecond. */
    const send = (text) => {
      const bytes = Buffer.from(text, 'latin1')
      let at = 0
      const timer = setInterval(() => {
        if (at >= bytes.length) return clearInterval(timer)
        stream.send(2, bytes.subarray(at, (at += 4000)))
      }, 1)
    }
    // 1. One escape string of five times the mark (an inline image), to an emulator that answers at once: it arrives whole.
    const image = '\x1b]1337;File=inline=1:' + 'QUJD'.repeat(50000) + '\x07'
    send('before\r\n' + image + 'after\r\n')
    await waitUntil('the end of it', 5000, () => E.text.includes('after\r\n'))
    assert.ok(E.text.includes(image), `${who}: the string reaches the emulator whole, with nothing of ours inside it`)
    await sleep(150) // longer than gapMs
    let f = term.flow
    assert.deepStrictEqual([f.state, f.holds, f.stalls, f.drops, f.droppedBytes, f.slow, E.text.includes('[skipping]')], ['flowing', 0, 0, 0, 0, false, false], `${who}: ${JSON.stringify(f)}`)
    assert.ok(f.unacked < 4000 && f.peak > 200000, `${who}: and all of it is acknowledged afterwards (${f.unacked} left, peak ${f.peak})`)
    // 2. A hold that began with queries open ends when they are all answered, however much has followed the last of them.
    if (own) {
      E.auto = false
      send(('z'.repeat(3998) + '\r\n').repeat(5) + '\x1b]1337;File=inline=1:' + 'QUJD'.repeat(10000))
      await waitUntil('the stream to be held', 3000, () => term.paused && term.flow.state === 'holding')
      await sleep(30)
      assert.ok(E.asked.length >= 5 && term.flow.unacked > 40000)
      E.answer()
      f = term.flow
      assert.deepStrictEqual([f.state, f.open, term.paused], ['flowing', 0, false], 'read again: there is no query left to wait for')
      assert.ok(f.unacked >= 12000, `although ${f.unacked} bytes are unacknowledged, more than the low-water mark`)
      E.auto = true
      send('QUJD'.repeat(20000) + '\x07done\r\n')
      await waitUntil('the end of it', 5000, () => E.text.includes('done\r\n'))
      await sleep(150)
      f = term.flow
      assert.deepStrictEqual([f.state, f.holds, f.stalls, f.drops], ['flowing', 1, 0, 0], JSON.stringify(f))
    }
    // 3. The same string to an emulator that has a query open and does not answer it: that one is behind.
    E.auto = false
    send('z'.repeat(3998) + '\r\n' + image + 'after\r\n')
    await waitUntil('output to be dropped', 3000, () => term.flow.state === 'dropping')
    assert.ok(E.log.includes(own ? '{dropping:stalled}' : '{dropping:viewer}'))
    link.close()
    srv.close()
  }
})

test('flow: the paints come as without it, each followed by a query; one that is due while output is dropped waits for the emulator', async () => {
  let stream
  let formats = 0
  const { srv } = await mockRex(
    (c) => {
      stream = c
      c.send(2, EMPTY_SNAPSHOT)
    },
    {
      onRequest: (msg, reply) => {
        if (msg.method !== 'block.method' || msg.payload.method !== 'format') return false
        const n = formats++
        setTimeout(() => reply({ content: n === 0 ? '\x1b[?1049h\x1b[HEDITOR' : `PRIMARY${n}`, eof: true }), 10)
        return true
      },
    },
  )
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: true, flow: { every: 4000, high: 40000, low: 12000, gapMs: 100, redrawMs: 0, probeMs: 100 } })
  const E = emulator(term)
  await sleep(80)
  await settled(term, E)
  // Painted on the alternate screen; the program leaves it: painted again, as without flow control.
  stream.send(2, Buffer.from('redraw\x1b[?10', 'latin1'))
  stream.send(2, Buffer.from('49lprompt$ ', 'latin1'))
  await sleep(80)
  await waitUntil('the repaint and its query', 5000, () => E.log.join('').includes('\x1b[?2000001$p'))
  assert.strictEqual(E.log.join(''), '<open>\x1bc\x1b[?1049h\x1b[HEDITOR\x1b[?2000000$predraw\x1b[?1049lprompt$ <screen>\x1bcPRIMARY1\x1b[?2000001$p')
  assert.deepStrictEqual(term.lastPaint, { reason: 'screen', bytes: 10 })
  // refresh() while output arrives: held, replayed after the paint, and painted once more when the stream is quiet.
  const painted = term.refresh()
  stream.send(2, Buffer.from('during;'))
  await painted
  await sleep(250)
  assert.ok(E.log.join('').endsWith('<refresh>\x1bcPRIMARY2\x1b[?2000002$pduring;<verify>\x1bcPRIMARY3\x1b[?2000003$p'), JSON.stringify(E.log.slice(-8)))
  assert.deepStrictEqual([term.flow.unacked, term.flow.acks], [0, 4])
  // Output is being dropped (the emulator stopped answering), and a paint falls due (here the consumer asks for
  // one): nothing is painted until the emulator has caught up, and then it is the newest screen.
  E.auto = false
  const stop = sendChunks(stream, 100000, 2000, 2)
  await waitUntil('output to be dropped', 3000, () => term.flow.state === 'dropping')
  stop()
  await sleep(50)
  const shown = E.log.filter((e) => e.startsWith('<')).length
  const before = formats
  await term.refresh() // asked for by the consumer meanwhile: read, but not handed on
  assert.strictEqual(formats, before + 1)
  assert.strictEqual(E.log.filter((e) => e.startsWith('<')).length, shown, 'no paint goes to an emulator that is behind')
  assert.strictEqual(term.lastPaint.reason, 'verify')
  E.auto = true
  E.answer()
  await waitUntil('the repaint', 3000, () => term.flow.state === 'flowing')
  await sleep(50)
  const last = E.log.slice(E.log.lastIndexOf('{flowing}')).join('')
  assert.ok(new RegExp(`^\\{flowing\\}<refresh>\\x1bcPRIMARY${formats - 1}\\x1b\\[\\?\\d+\\$p$`).test(last), JSON.stringify(last))
  link.close()
  srv.close()
})

test('flow: output is handed on in bursts with a pause between them, not as one block', async () => {
  let stream
  const { srv } = await mockRex((c) => {
    stream = c
    c.send(2, EMPTY_SNAPSHOT)
  })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: true, flow: { every: 1e9, high: 1e9, burst: 20000, burstMs: 30 } })
  const E = emulator(term)
  // A burst is what is handed on between two pauses of the reading. Counted that way and not by the clock, so
  // that a machine that stalls in the middle of one piece of output does not make one burst look like two.
  const bursts = [] // [when it began, bytes]
  let resumed = true
  const unpause = term._unpause
  term._unpause = function (why) {
    const was = this.paused
    const result = unpause.call(this, why)
    if (was && !this.paused) resumed = true
    return result
  }
  term.on('data', (b) => {
    if (resumed) bursts.push([performance.now(), 0])
    resumed = false
    bursts[bursts.length - 1][1] += b.length
  })
  await sleep(100)
  await settled(term, E) // bursts are paced only once the emulator has answered
  bursts.length = 0
  resumed = true
  // 400 KB written by the server at once: 100 messages in one piece.
  const frames = []
  for (let n = 0; n < 100; n++) frames.push(frame(2, Buffer.from(`<${String(n).padStart(6, '0')}>`.padEnd(4000, '.'))))
  const t0 = Date.now()
  stream.socket.write(Buffer.concat(frames))
  await waitUntil('all of it', 5000, () => chunkNumbers(E.text).length === 100)
  const took = Date.now() - t0
  assert.ok(inOrder(chunkNumbers(E.text), 100), 'every chunk arrived once, in order')
  // No burst is more than `burst` bytes and what one socket read adds to them, and none begins sooner than
  // burstMs after the one before it (less what a timer may be early by).
  const sizes = bursts.map((x) => x[1])
  const apart = bursts.slice(1).map((x, i) => Math.round(x[0] - bursts[i][0]))
  assert.ok(bursts.length >= 5 && Math.max(...sizes) <= 20000 + 65536, `bursts of ${sizes.join(', ')} bytes`)
  assert.ok(Math.min(...apart) >= 28, `bursts began ${apart.join(', ')} ms apart`)
  assert.ok(took >= 120, `400 KB in bursts of at least 20 KB, 30 ms apart, took ${took} ms`)
  assert.deepStrictEqual([term.flow.holds, term.flow.drops], [0, 0])
  // Output slower than that is not paused at all.
  await sleep(100) // past the pause after the last burst
  assert.strictEqual(term.paused, false, 'the pause after the last burst is over')
  let paused = false
  const watch = setInterval(() => (paused = paused || term.paused), 1)
  sendChunks(stream, 60, 2000, 10) // 6 KB in 30 ms
  await waitUntil('the slow output', 5000, () => chunkNumbers(E.text).length === 160)
  clearInterval(watch)
  assert.strictEqual(paused, false)
  link.close()
  srv.close()
})

test('paint: output that arrives during a paint is held up to a limit, then the stream waits for the paint', async () => {
  let stream
  let slow = 0
  const { srv } = await mockRex(
    (c) => {
      stream = c
      c.send(2, EMPTY_SNAPSHOT)
    },
    {
      onRequest: (msg, reply) => {
        if (msg.method !== 'block.method' || msg.payload.method !== 'format' || !slow) return false
        setTimeout(() => reply({ content: 'SCREEN', total: 6, eof: true }), slow)
        return true
      },
    },
  )
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  let text = ''
  const reasons = []
  term.on('snapshot', (i) => reasons.push(i.reason))
  term.on('data', (b) => (text += b.toString('latin1')))
  await sleep(100)
  // 1. A screen that takes 400 ms to read while 6 MB arrive: the stream is paused once 1 MiB is held.
  slow = 400
  const painted = term.refresh()
  sendChunks(stream, 100, 60000, 1)
  await waitUntil('the stream to wait for the paint', 2000, () => term.paused)
  await sleep(100)
  assert.ok(term._heldBytes > 1048576 && term._heldBytes <= 1048576 + 3 * 65536, `held: ${term._heldBytes}`)
  await painted
  assert.strictEqual(term.paused, false)
  await waitUntil('all of it', 5000, () => chunkNumbers(text).length === 100)
  assert.ok(inOrder(chunkNumbers(text), 100), 'every chunk arrived once, in order')
  assert.ok(text.indexOf('\x1bcSCREEN', 10) < text.indexOf('<000000>'), 'after the paint')
  // 2. A screen that does not come for long: the stream is read again after a second, whatever the paint does.
  slow = 1
  await sleep(400) // past the repaint that follows replayed output
  text = ''
  slow = 1800
  const late = term.refresh()
  sendChunks(stream, 40, 60000, 1)
  await waitUntil('the stream to wait for the paint', 2000, () => term.paused)
  const t0 = Date.now()
  await waitUntil('the stream to be read again', 3000, () => !term.paused)
  assert.ok(Date.now() - t0 >= 800 && Date.now() - t0 < 1500, `read again after ${Date.now() - t0} ms`)
  await waitUntil('the output to be held', 3000, () => term._heldBytes === 40 * 60000)
  assert.strictEqual(chunkNumbers(text).length, 0, 'still held for the paint')
  await late
  assert.ok(inOrder(chunkNumbers(text), 40))
  link.close()
  srv.close()
})

/**
 * `format` and `blob_read` as the server does them for a result of `content`: a first reply of at
 * most `part` bytes, then parts read from any byte offset. A part never ends inside a character;
 * one that begins inside a character has U+FFFD for each byte of the character it cut into.
 */
function screenServer(content, part) {
  const bytes = Buffer.from(content, 'utf8')
  const slice = (from) => {
    let end = Math.min(bytes.length, from + part)
    while (end < bytes.length && end > from && (bytes[end] & 0xc0) === 0x80) end--
    return { text: bytes.subarray(from, end).toString('utf8'), eof: end >= bytes.length }
  }
  return (msg, reply) => {
    if (msg.method !== 'block.method') return false
    const args = msg.payload.args
    if (msg.payload.method === 'format') {
      const first = slice(0)
      reply(first.eof ? { content: first.text, total: bytes.length, eof: true } : { content: first.text, id: 7, total: bytes.length })
      return true
    }
    if (msg.payload.method === 'blob_read') {
      const p = slice(Math.min(args.offset, bytes.length))
      reply({ id: 7, data: p.text, total: bytes.length, eof: p.eof })
      return true
    }
    return false
  }
}

test('paint helpers: the head, the last lines, and a hyperlink that is open at the cut', () => {
  const head = '\x1b[?2004h\x1b[3g\x1b[9G\x1bH\x1b[17G\x1bH\x1b[H'
  assert.strictEqual(paintHeadEnd(head + 'one\r\ntwo'), head.length)
  assert.strictEqual(paintHeadEnd('\x1b[?1049h\x1b[H\x1b[0m\x1b[1mTOP\r\n\x1b[5;16H'), 11)
  assert.strictEqual(paintHeadEnd('\x1b[H'), 3)
  assert.strictEqual(paintHeadEnd('SCREEN'), -1, 'no head')
  assert.strictEqual(paintHeadEnd('text first\x1b[H'), -1, 'text before the cursor is homed: not the layout this relies on')
  assert.strictEqual(paintHeadEnd('\x1b[?7l\r\n\x1b[H'), -1)
  assert.strictEqual(paintHeadEnd('\x1b]7;file://h/p\x1b\\\x1b(0\x1b[H'), 22, 'any escape sequence may be in the head')
  const text = 'a\r\nb\r\n\r\nc'
  assert.deepStrictEqual([1, 2, 3, 4, 5].map((n) => lastLinesStart(text, n)), [8, 6, 3, -1, -1], 'the line break before the first line kept has to be there')
  assert.strictEqual(lastLinesStart(text, 2, 6), -1, 'and not before `from`')
  assert.strictEqual(lastLinesStart(text, 2, 5), -1)
  assert.strictEqual(lastLinesStart(text, 2, 4), 6)
  assert.strictEqual(lastLinesStart('\r\nx', 1), 2)
  assert.strictEqual(lastLinesStart('\r\nx', 2), -1)
  assert.strictEqual(lastLinesStart('', 1), -1)
  const link = '\x1b]8;;https://example.invalid/a;b\x1b\\'
  const wrapped = `x ${link}LLLL\r\nLLLL\x1b]8;;\x1b\\ y\r\nz`
  assert.strictEqual(openLinkAt(wrapped, wrapped.indexOf('\r\n') + 2), link, 'a link that wraps is still open on the next line')
  assert.strictEqual(openLinkAt(wrapped, wrapped.lastIndexOf('\r\n') + 2), '', 'closed again')
  assert.strictEqual(openLinkAt(wrapped, 2), '')
  assert.strictEqual(openLinkAt(wrapped, 10), '', 'inside the sequence itself')
  assert.strictEqual(openLinkAt('\x1b]8;id=7;http://x\x07', 0), '')
  const idLink = '\x1b]8;id=7;http://x\x1b\\'
  assert.strictEqual(openLinkAt(idLink + 'L\r\nL', idLink.length + 3), idLink, 'parameters are kept')
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`)
  const state = '\x1b[4;7H\x1b[0m'
  const content = head + lines.join('\r\n') + state
  assert.strictEqual(limitPaint(content, 3), head + lines.slice(-3).join('\r\n') + state)
  assert.strictEqual(limitPaint(content, 9), head + lines.slice(-9).join('\r\n') + state)
  assert.strictEqual(limitPaint(content, 10), content, 'all ten lines are wanted')
  assert.strictEqual(limitPaint(content, 500), content)
  assert.strictEqual(limitPaint('SCREEN', 1), 'SCREEN', 'content without the known head is left whole')
  assert.strictEqual(limitPaint(head + wrapped, 2), head + link + 'LLLL\x1b]8;;\x1b\\ y\r\nz', 'the link is opened again for the line it continues on')
})

test('paint: with historyLines only the head and the end of a large screen are fetched', async () => {
  const head = '\x1b[?1h\x1b[?2004h\x1b[3g\x1b[9G\x1bH\x1b[H'
  const state = '\x1b[3;20r\x1b[24;9H\x1b[0m\x1b[1m'
  const make = (count, pad) => Array.from({ length: count }, (_, i) => `${pad}${String(i).padStart(5, '0')} \x1b[0m\x1b[1m漢字かな\x1b[0m 😀 ${'x'.repeat(i % 40)}`)
  // 24 rows are known; a paint keeps historyLines + max(2 x 24, 200) lines.
  const kept = (lines, history) => '\x1bc' + head + lines.slice(-(history + 200)).join('\r\n') + state
  let nudged = 0
  for (const [count, history, part, pad] of [[3000, 10, 100000, ''], [3000, 10, 100000, 'a'], [3000, 10, 100000, 'ab'], [3000, 300, 9000, ''], [3000, 300, 9000, 'a'], [3000, 300, 9000, 'ab'], [3000, 300, 9000, 'abc'], [150, 10, 100000, ''], [900, 600, 3000, '']]) {
    const lines = make(count, pad)
    const content = head + lines.join('\r\n') + state
    const { srv, state: server } = await mockRex((c, nonce) => c.send(2, Buffer.concat([EMPTY_SNAPSHOT, Buffer.from(`\x1b_rex1;${nonce};{"type":"resize","cols":80,"rows":24}\x1b\\`, 'latin1')])), { onRequest: screenServer(content, part) })
    const link = await connect({ socketPath: srv.sock })
    const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false, historyLines: history })
    let paint = null
    term.on('data', (b) => (paint = paint === null ? b.toString('utf8') : paint))
    await waitUntil('the paint', 3000, () => paint !== null)
    const total = Buffer.byteLength(content)
    const reads = server.requests.filter((r) => r.payload.method === 'blob_read').map((r) => r.payload.args.offset)
    const name = `${count} lines, history ${history}, parts of ${part}, pad "${pad}"`
    assert.strictEqual(paint, kept(lines, history), `${name}: the paint is the head, the last ${history + 200} lines and the state after them`)
    assert.deepStrictEqual(term.lastPaint, { reason: 'open', bytes: Buffer.byteLength(paint) })
    if (count === 150) {
      assert.deepStrictEqual(reads, [], `${name}: a screen that fits one reply is cut down here`)
    } else if (count === 900) {
      // most of this one is wanted: it is read in order, from where the first reply ended, and cut down here
      assert.ok(reads[0] > 2900 && reads[0] <= 3000 && reads.every((o, k) => k === 0 || o > reads[k - 1]) && reads.length > 10, `${name}: ${reads.slice(0, 4)}`)
    } else {
      const fetched = reads.reduce((sum, offset) => sum + Math.min(part, total - offset), 0)
      assert.ok(reads.length >= 1 && reads[0] > total / 2 && fetched < total / 2, `${name}: ${reads.length} parts from offset ${reads[0]} of ${total}`)
      // A part that does not reach the end must not begin inside a character: the read starts again a byte later.
      for (let k = 1; k < reads.length; k++) if (reads[k] === reads[k - 1] + 1) nudged++
    }
    link.close()
    srv.close()
  }
  assert.ok(nudged >= 1, 'at least one of the multi-part reads began inside a character and was started again')
  // Without historyLines everything is fetched, as before.
  const lines = make(2000, '')
  const content = head + lines.join('\r\n') + state
  const { srv, state: server } = await mockRex((c) => c.send(2, EMPTY_SNAPSHOT), { onRequest: screenServer(content, 20000) })
  const link = await connect({ socketPath: srv.sock })
  const term = await link.openTerminal({ sessionId: 's', blockId: 'b', own: false })
  let paint = null
  term.on('data', (b) => (paint = paint === null ? b.toString('utf8') : paint))
  await waitUntil('the paint', 3000, () => paint !== null)
  assert.strictEqual(paint, '\x1bc' + content)
  // Set later, it applies to the next paint.
  term.historyLines = 0
  paint = null
  await term.refresh()
  assert.strictEqual(paint, '\x1bc' + head + lines.slice(-200).join('\r\n') + state)
  assert.ok(server.requests.filter((r) => r.payload.method === 'blob_read').length < 12)
  link.close()
  srv.close()
})

;(async () => {
  let failed = 0
  for (const [name, fn] of tests) {
    try {
      await fn()
      console.log(`ok   ${name}`)
    } catch (err) {
      failed++
      console.log(`FAIL ${name}\n     ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n     ') : err}`)
    }
  }
  console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`)
  setTimeout(() => process.exit(failed ? 1 : 0), 100)
})()
