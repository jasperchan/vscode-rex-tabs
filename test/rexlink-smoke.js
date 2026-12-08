#!/usr/bin/env node
'use strict'
/**
 * Headless smoke test for rexlink.js against a live Rex server.
 *
 *   node test/rexlink-smoke.js <session label or ID> <block ID> [socket path]
 *
 * It creates nothing: point it at a scratch session's terminal block. It takes
 * ownership of that block, types into it and resizes it, so never aim it at a
 * terminal someone is using. Exits 0 on success, 1 with a reason otherwise.
 */
const os = require('os')
const path = require('path')
const { connect } = require('../rexlink')

const [sessionArg, blockArg, socketArg] = process.argv.slice(2)
const socketPath = socketArg || process.env.REX_SOCKET || path.join(os.homedir(), 'Library/Application Support/rex/server.sock')

function fail(reason) {
  console.error(`FAIL: ${reason}`)
  process.exit(1)
}

function withTimeout(promise, ms, what) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function main() {
  if (!sessionArg || !blockArg) fail('usage: rexlink-smoke.js <session label or ID> <block ID> [socket path]')

  const link = await connect({ socketPath, clientLabel: 'rexlink-smoke' })
  console.log(`connected: api revision ${link.apiRevision}, ${link.clientId}`)
  link.on('close', (err) => {
    if (err) fail(`control connection lost: ${err.message}`)
  })

  let sessionId = sessionArg
  if (!sessionArg.startsWith('session:')) {
    const { sessions } = await link.call('session.list', {})
    const matches = (sessions || []).filter((s) => s.label === sessionArg)
    if (matches.length !== 1) fail(`${matches.length} sessions are labelled ${JSON.stringify(sessionArg)}`)
    sessionId = matches[0].session_id
  }
  await link.watchSession(sessionId)

  const term = await link.openTerminal({ sessionId, blockId: blockArg, cols: 100, rows: 30, own: true })
  let received = Buffer.alloc(0)
  let sawOutput = null
  let sawSnapshot = null
  const snapshot = new Promise((resolve) => (sawSnapshot = resolve))
  const output = new Promise((resolve) => (sawOutput = resolve))
  let snapshotInfo = null
  let dataAfterSnapshot = 0
  term.on('error', (err) => console.log(`terminal error: ${err.message}`))
  term.on('message', (msg) => console.log(`rex message: ${JSON.stringify(msg)}`))
  term.on('snapshot', (info) => {
    snapshotInfo = info
    dataAfterSnapshot = 0
  })
  term.on('data', (buf) => {
    if (buf.includes('\x1b_rex1;')) fail('a rex1 message leaked into the data stream')
    if (snapshotInfo && dataAfterSnapshot === 0) {
      dataAfterSnapshot = buf.length
      sawSnapshot(buf.length)
      return
    }
    received = Buffer.concat([received, buf])
    // The typed command echoes as rexlink-$((6*7)); only the shell prints rexlink-42.
    if (received.includes('rexlink-42')) sawOutput()
  })
  term.on('close', (info) => {
    if (info.reason !== 'disposed') fail(`terminal stream closed: ${JSON.stringify(info)}`)
  })

  const snapshotBytes = await withTimeout(snapshot, 10000, 'the snapshot')
  console.log(`snapshot: ${snapshotBytes} bytes of VT (binary Ghostty snapshot in the stream: ${term.snapshotBytes} bytes, skipped)`)

  let size = await link.blockCall(sessionId, blockArg, 'size')
  console.log(`size after open: ${size.columns}x${size.rows}, owner ${size.owner}`)
  if (size.columns !== 100 || size.rows !== 30) fail(`open at 100x30 gave ${size.columns}x${size.rows}`)
  if (size.owner !== link.clientId) fail(`block owner is ${size.owner}, not this client ${link.clientId}`)

  term.write('echo rexlink-$((6*7))\n')
  await withTimeout(output, 10000, '"rexlink-42" in the output')
  console.log(`output: saw rexlink-42 (${received.length} live bytes)`)

  await term.resize(90, 25)
  size = await link.blockCall(sessionId, blockArg, 'size')
  console.log(`size after resize: ${size.columns}x${size.rows}`)
  if (size.columns !== 90 || size.rows !== 25) fail(`resize to 90x25 gave ${size.columns}x${size.rows}`)

  const closed = new Promise((resolve) => term.once('close', resolve))
  term.dispose()
  const info = await withTimeout(closed, 5000, "the terminal's close event")
  console.log(`disposed: ${JSON.stringify(info)}`)
  link.close()
  console.log('PASS')
  // Let the close handshakes go out before the process ends.
  setTimeout(() => process.exit(0), 200)
}

main().catch((err) => fail(err && err.message ? `${err.message}${err.code ? ` [${err.code}]` : ''}` : String(err)))
