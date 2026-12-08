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
const { connect, WebSocketClient, RexApcParser, SnapshotScanner, VtTracker, replyLength, snapshotEnd, isUserInput } = require('../rexlink')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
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
  const control = { pong: false, sockets: new Set() } // pong: answer the client's pings, as the real server does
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
        if (f.opcode === 9 && control.pong) socket.write(frame(10, f.payload))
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
