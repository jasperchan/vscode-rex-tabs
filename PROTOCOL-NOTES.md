# Rex wire protocol notes (for rexlink.js)

Sections 1-7 were observed live on 2026-12-08 against the local server (API revision 31, Unix socket) in scratch sessions; section 8 lists what was not. IDs are shortened.

## 1. Transport and hello

- Plain HTTP/1.1 WebSocket upgrade on the Unix socket (any Host). Auth is the socket peer uid.
- Control: `GET /api/control`, `Sec-WebSocket-Protocol: rex.control.v1`, JSON text messages. rexlink offers no `permessage-deflate`; the server then sends uncompressed frames.
- Client sends first (within 5 s): `{"type":"hello","api_revision":31,"client":{"kind":"other","platform":"macos","name":"rexlink","version":"0.1.0","label":"<clientLabel>"}}`
- Server: `{"type":"welcome","protocol":"rex.control.v1","limits":{"max_message_bytes":1048576},"client":{"id":"client:…","reconnect_token":"…"},"api_revision":31,"api_server_revision":31}`
- Missing socket (ENOENT, observed): `connect()` rejects with code `REX_UNREACHABLE`.
- Size limit: a request of exactly 1,048,576 bytes is accepted; one byte more closes the control connection with 1009 `read limited at 1048577 bytes`. `link.call` therefore refuses a larger request itself (`REX_TOO_LARGE`) without sending it. A reply that would be larger fails with `too_large` 413.
- The server answers a client's pings on control and data connections alike, and pings both itself every 120 s. rexlink pings each every 30 s and gives a connection up (`REX_UNRESPONSIVE`) when nothing at all arrives within 10 s of a ping.

## 2. Calls

- Request: `{"type":"request","id":"rl-7","method":"session.view","payload":{"session_id":"session:…"}}`; response: `{"type":"response","id":"rl-7","seq":N,"payload":{…}}` or `…"error":{"code","message","status"}}`.
- Errors seen: `conflict` 409 "stream is not attached to session …" (session method before attach), `method_not_found` 404, `not_found` 404 (data.connect on a closed block), `session_not_found` 404 (after kill), `bad_request` 400 (wrong arg type).
- Block methods: `block.method` with `{"session_id","block_id","method":"size","args":{}}`. Same as rexa at revision 24; nothing rexa does had to change for revision 31.

## 3. Watching sessions

- `session.attach {session_id}` -> `{"client_id","view":{revision,session_id,label,active_window_id,windows:[{window_id,label,focused_block_id,layers:[{layout,blocks:[{block_id,label,creator_name,flavor,host_id}]}]}]}}`. After it, every event of that session arrives, `block_event` included. It makes this client a member of the session (others see `client_connected`) and is required for `data.connect` and `session.own_block`. This is `link.watchSession`.
- `session.attach_all {event_scope:"session"|"all"}` -> `{"sessions":[{session_id,label}]}`, joins nothing (`link.watchAll`). Observed: scope `session` delivers every session's lifecycle events plus `session_created` / `session_destroyed`, but no `block_event`; scope `all` also delivers `block_event` for every session, and `client_joined` / `client_left`.
- `session.detach {session_id}` ends the attachment; its open data streams close with 1001 `data provider canceled`.
- Event envelope: `{"type":"event","seq":N,"payload":{"type":"session_event","payload":{"session_id","event":{"type","payload"}}}}`. Block events nest once more: `event = {"type":"block_event","payload":{"block_id","creator_name":"com.superlogical.terminal","name":"title_changed","payload":{…}}}`. Server events (`session_created`, `session_destroyed`) are not wrapped in `session_event`.
- rexlink emits `{seq,type,payload}` and adds `sessionId`, `event`, and for block events `blockId`, `creator`, `name`, `data`.

## 4. Events observed (session events unless noted, in arrival order)

`[active]` stands for `active_window_changed {window_id:<the window that is active next>}`, sent only when the window that closed was the session's active one.

| Action | Events |
| --- | --- |
| Window created (`rex window new`, focus default) | block_event `process_changed {generation:1,foreground:null}`, `block_created {block_id}`, `block_owner_changed {block_id,owner,reason:"create"}`, `window_created {window_id,label}`, `active_window_changed {window_id}`, `session_view_changed {revision}`; then `block_owner_changed {block_id,previous,reason:"disconnect"}` + `session_view_changed` when the CLI leaves; later block_events `process_changed` (foreground zsh), `title_changed`, `pwd_changed` |
| Window created with `--focus=false` | same, without `active_window_changed` |
| Active window changed (`rex window focus`) | `active_window_changed {window_id}`, `session_view_changed` |
| Focus moved to another pane of the same window, block label set | only `session_view_changed`; read `session.view` for `focused_block_id` / labels |
| Window renamed | `window_label_changed {window_id,label}`, `session_view_changed` |
| Split created (`session.new_split`) | `process_changed`, `block_created`, `block_owner_changed`, `session_view_changed` (no window event) |
| Shell exits (`exit` typed; last block of its window) | block_event `child_exited {exit_code:0}`, `window_closed {window_id}`, `[active]`, `session_view_changed`, `block_closed {block_id}` |
| Block closed from outside (`rex block close`, last in window) | `window_closed`, `[active]`, `session_view_changed`, `block_closed`. No `child_exited` |
| Window closed from outside (`rex window close`) | `window_closed`, `[active]`, `session_view_changed`, `block_closed` |
| Pane closed, window survives (`block.close`) | `session_view_changed`, `block_closed` |
| Program exits in a `--keep-open` terminal | block_event `child_exited {exit_code:3,error:"exit status 3"}`; block and stream stay open |
| Session killed | `client_disconnected` per client, `session_view_changed`, `block_closed` per block (no `window_closed`), then server event `session_destroyed {session_id}` |
| Our own take + resize | `block_owner_changed {block_id,owner,reason:"take"}`, `session_view_changed`, block_event `size_changed {columns,rows,cell_width_px,cell_height_px,owner,principal}` |
| Program status (OSC 7501) | block_event `program_status_changed {id:"",record:{state,msg,updated_at,owner},reason:"report"}` |
| Any client attaches / detaches (every CLI command does) | `client_connected {client_id,principal,connected_at}` / `client_disconnected` |

`exit_code` is not the shell's exit status: `exit 3` typed in a default shell block also gave `child_exited {exit_code:0}` (and `close.exitCode` 0). `sh -c 'exit 3'` under `--keep-open` gave 3.

## 5. Data stream (terminal output)

1. `session.attach`, then `data.connect {session_id,block_id,data_ref_id:"terminal",subprotocol:"rex.data.terminal.v1"}` -> `{"ticket":"<22 base64url chars>","expires_in_ms":60000}`. Single use.
2. `GET /api/data`, subprotocol `rex.data.terminal.v1`. Send one binary message: `0x01` + 16 ticket bytes.
3. Server answers with one binary message, 32 bytes: `0x81`, 16-byte reconnect token, 3 zero bytes, u32le keep time (60000 ms), u64le nonce. A refusal is `0x82 <reason>` followed by a close. Seen: `0x02`, a second stream to the same block from the same client. It also came for up to about 15 ms after that client had closed a stream (status 1000) whose snapshot was still being sent (seen with 8,000 and 40,000 lines of scrollback, not with an empty screen).
4. Stream bytes follow as binary messages of at most 65,536 bytes whose boundaries mean nothing. First a binary Ghostty snapshot: `GHOSTSNP 01 00`, then records of `tag u16le, length u32le, 4 bytes (checksum?), payload`; tag 6 (length 0) is last. Tag order seen: `1 2 3 3 2 3 7 5 4 4 6` (empty shell, 1.6 KB) and `1 2 3 2 3 7 5 4 3×17 4 6` (8,000 lines, 1.3 MB in 20 messages); 60,000 lines gave 23.2 MB in 354 messages. rexlink skips it as it streams, keeping none of it.
5. Right after it: `ESC _ rex1;<nonce>;{"type":"resize","cols":100,"rows":30,"cell_width_px":8,"cell_height_px":16,"owner":"client:…"|null} ESC \`. The same message follows every size change, whoever caused it. After the first `resize`, and after each `set_theme`: `{"type":"theme","foreground":"d0d0d0","background":"#101820","palette":["1=#ef5350"],"scheme":"dark"}` (bare `{"type":"theme"}` once cleared; none at all for a block never themed). `{"type":"child_exited","exit_code":N}` arrives when the program exits. Then raw pty bytes.
6. A program-printed `ESC _ rex1;12345;{…} ESC \` (wrong nonce) and other APC strings stay in the output.
7. Closes seen: 4000 `block closed` (shell exit, block / window close, session kill), 1001 `data provider canceled` (session.detach), 1000 when we close. rexlink closes its streams itself when the control connection ends.

**Painting in rexlink:** xterm.js cannot read the Ghostty snapshot, so the screen is painted from `block.method format` instead (as rexa does): `{format:"vt",max_bytes:983040,extra_charsets,extra_cursor,extra_hyperlink,extra_keyboard,extra_kitty_keyboard,extra_modes,extra_protection,extra_pwd,extra_scrolling_region,extra_style,extra_tabstops}` -> `{content,total,eof:true}`, or when larger `{content,id,total}` (no `eof`), continued with `blob_read {id,offset:<bytes so far>,max_bytes}` -> `{id,data,total,eof}`. Reassembly matched `total` (1.5 MB). The content has no reset of its own, so rexlink emits `ESC c` + content: the 'data' after each 'snapshot' event already contains a full reset. Nothing ties a `format` reply to a position in the stream (a reply took 1.6-3.2 ms and showed the screen as it was about 2 ms before the reply arrived, by which time the stream had delivered more), so:
- `format` is requested when the first stream bytes arrive. Output received before the request is in the paint and is skipped; output received after it is held and replayed after the paint. Nothing is lost, but the first of the replayed output can be drawn twice (1 to 31 lines of a program printing 2,000 to 13,000 lines/s). rexa drops that output instead and can lose some.
- If output was replayed, the screen is painted once more ('snapshot' reason `verify`) as soon as the stream has been quiet for 150 ms, provided that happens within 3 s of the paint. A program that never pauses is not repainted and keeps the duplicate.
- While the alternate screen is up (modes 47, 1047, 1049) `format` returns only that screen, its content starting with the mode (`ESC[?1049h`). A terminal painted then is painted again (reason `screen`) when the program leaves the alternate screen, which is when primary screen and scrollback appear.
- A repaint also resets the emulator's parser, so the escape sequence or UTF-8 character the output had stopped inside is sent again after the paint, ahead of the held output.

## 6. Input and size

- Keystrokes: `block.method write {"data":"<utf-8 text>"}` -> `{"bytes_written":N}` (rexa's path). Calls are not ordered by the server, so rexlink sends one at a time and batches what queues up, in pieces of at most 256 KiB as encoded (a 1.5 MB paste took 6 requests and arrived intact).
- Rex's own terminal answers a program's queries: with no client answering, `ESC[6n`, `ESC[c` and `ESC[?2026$p` got `ESC[2;1R`, `ESC[?62;22c` and `ESC[?2026;2$y`; the queries also reach 'data'. An emulator's second answer would be typed into the program, so `term.write` drops replies as rexa's keys.rs does: `CSI…R` (cursor report, but not `CSI 1;2..16 R`, which is F3 with modifiers), `CSI…n`, `CSI…t`, `CSI ?/>/= … c`, `CSI ? … u`, `CSI … $y`, and whole OSC / DCS / APC strings. Unlike rexa it leaves a bracketed paste untouched.
- `block.method resize {"columns":90,"rows":25}` -> `{}`. Applies at once if the caller owns the block or nobody does; otherwise it is only recorded and applies when the caller takes ownership. `term.resize` ignores a size that is not two numbers >= 1 instead of asking for 1x1.
- `block.method size {}` -> `{"columns","rows","cell_width_px","cell_height_px","owner":"client:…"|null,"desired":[{client_id,columns,rows,updated_at}]}`.

## 7. Ownership

- `session.own_block {session_id,block_ids:[…],mode:"take"}` -> `{"blocks":[{block_id,owner}]}`. `own:true` reads `size`, then take, resize, and opens the stream (rexa's order). If the open then fails, rexlink resizes back to what `size` said and disowns before it rejects.
- `session.disown_block {session_id,block_ids}`: sent whenever an `own` terminal closes, unless the block or the control connection is gone; `size` then shows `owner:null`. It does not take the block from another client that owns it by then.
- One terminal per block per link: a second `openTerminal` is refused locally (reject reason 2) with no request sent. After `dispose()` the next open waits for the old socket to close and the disown to be answered, then retries a reason-2 refusal with a new ticket (see 5.3).
- A second client taking the block and resizing changes the real size; both streams get the `resize` message naming the new owner. `term.takeOwnership()` takes it back and the size this client last asked for applies again.
- Blocks created by a CLI command are owned by that CLI client until it disconnects, then by nobody.

## 8. Not verified

- Anything inside VS Code: that xterm.js answers queries through `handleInput` (the reply filter was tested with simulated replies), and how repaints look on screen.
- How Rex.app reacts when rexlink takes a block it is showing (the app was not driven).
- Data stream RESUME (`0x02` + token + u64 byte count): documented, not implemented in rexlink.
- A second snapshot inside one connection: never seen; rexlink only expects one at the start.
- `client_connection_changed`, close codes 1008 / 1011 / 1013, reject reasons other than `0x02`.
- Server shutdown, crash or freeze with streams open (the user's server was not stopped): a server that stops answering was tested against a mock only, as were server-sent fragmented frames, ECONNREFUSED on a stale socket, call timeouts and frames over 1 MiB (`test/rexlink-unit.js`).
- Non-UTF-8 input bytes: `write` takes a JSON string, so they cannot be sent this way.
- Remote (ssh / TCP) servers, and any API revision other than 31.
