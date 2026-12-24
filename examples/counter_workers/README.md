# counter_workers — Cloudflare Workers adapter for `discord_http`

A Blood package built to `wasm32-unknown-unknown` that exports the Discord interaction handler,
plus the Cloudflare Worker glue, `wrangler.toml`, a command-sync script and a Node harness that
drives the real wasm through the whole protocol.

```
examples/counter_workers/
├── package.blood              counter_workers: deps discord_http + http, ffi symbols, --allow-undefined
├── main.blood                 CounterState Ui + CounterUi/CounterLive + Host extern service + host bridge + exports
├── wrangler.toml              Worker entry, compatibility_date, KV binding STORE (placeholder id)
├── package.json               npm test -> node workers/test.mjs
└── workers/
    ├── index.js               Worker entry: imports the .wasm, createWorker at top level, default fetch
    ├── glue.js                host imports, KV preload, wasm calls, envelope parsing, effect draining
    ├── test.mjs               Node harness: Ed25519-signed interactions against the real wasm
    └── sync.mjs               PUT the slash command manifest with Discord
```

Commands in the bot: `/counter start:<i64>` renders `**Counter**`, `Count: N` and the
`+1` / `-1` / `Reset` / `Rename` buttons; `Rename` opens a modal whose `Title` input renames the
counter; `/slow url:<str>` is `background: true` (answers type 5, then edits the original message
from the background handler); `/upload` returns an `Update.Followup` carrying a `Reply.with_file`
file, so the host bridge queues a multipart `POST` that the JS glue sends as `FormData` with
`payload_json` + `files[0]`.

The bot has one UI type: `CounterState` (enum `Counter { title, count }` / `Slow { url }`) with an
`impl discord_http.Ui for CounterState` whose `view`/`update` receive the interaction
`discord_http.Context` as `ctx` and decode `CounterEvent` from the `EventInput`. Both
`handle` and `handle_background` provide
`discord_http.Settings = discord_http.Settings.Fixed(cfg)` for the parameterless generated
`CounterUi.App` / `CounterUi.Background` layers, and every stored view record carries
`ui = "counter_workers.CounterState"`.

## Build the wasm

`wasm-ld` is not on `PATH` on this machine; pass it with `BLOOD_WASM_LD`:

```sh
cd examples/counter_workers
BLOOD_WASM_LD=/home/kyza/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/gcc-ld/wasm-ld \
  blood build counter_workers.main --target wasm32-unknown-unknown --emit cdylib -o counter_workers.wasm
# ok: built counter_workers.main -> counter_workers.wasm
```

`--emit cdylib` is required: a plain exe build drops every `@export`. The current build is
1,082,808 bytes raw (350,933 bytes with `gzip -9`).

## Exports and ABI

The module exports two functions plus the compiler-generated helpers (`memory`,
`__wasm_call_ctors`, `blood_alloc`, `blood_free`, `__blood_last_trap_ptr`):

```
handle:            func (i32, i32, i32, i32, i32, i32, i32, i32) -> i32   (bytes written / needed)
handle_background: func (i32, i32, i32, i32) -> i32                       (bytes written / needed)
```

Blood declarations:

```blood
@export("handle")
pub fn handle(headers: [u8], body: [u8], preloaded: [u8], mut out: [u8]) -> u32

@export("handle_background")
pub fn handle_background(interaction_json: [u8], mut out: [u8]) -> u32
```

- `headers` is the raw header block text (`Name: value\r\n` per line, as passed to
  `http.call(.Post, "/", headers_text, body_text)`), `body` the raw request body bytes.
- `preloaded` is the KV value for the request's view key, or empty for a miss. The JS glue
  computes the view key before calling wasm: `interaction.id` for type 2 commands, the prefix
  before `:` of `data.custom_id` for type 3 components and type 5 modal submits, nothing for
  type 1 (PING) and type 4 (autocomplete).
- `out` is a host-owned buffer. The export returns the number of envelope bytes written, or the
  size needed when `out` is too small (the two-call protocol; nothing is written in that case
  and `glue.js` retries with a larger buffer, discarding effects recorded by the first attempt).
- Return values are `u32`, so JS reads them with `>>> 0`.

### Out-buffer envelope

Both exports write:

```
bytes 0..2  HTTP status, little-endian u16 (e.g. 200 -> c8 00)
bytes 2..4  reserved, zero
bytes 4..    response body bytes (UTF-8 JSON for status 200, plain text otherwise)
```

`glue.js` answers `Response` with `content-type: application/json` for status 200 and
`text/plain; charset=utf-8` for any other status. `handle_background` answers status 200 with an
empty body.

## Host imports

Declared as `shareable extern service Host` in `main.blood`, provided by the JS glue as module
`env`:

```
env.host_now_ns:             func () -> i64                          (u64 BigInt in JS)
env.host_store_put:          func (i32, i32, i32, i32, i64) -> void (key ptr/len, value ptr/len, ttl_ns)
env.host_store_delete:       func (i32, i32) -> void                 (key ptr/len)
env.host_rest_request:       func (i32, i32, i32, i32, i32, i32) -> void (method, url, body ptr/len)
env.host_rest_request_auth:  func (8 x i32) -> void                  (method, url, authorization, body ptr/len)
env.host_rest_request_files: func (14 x i32) -> void                 (method, url, authorization, payload_json, filename, content_type, data ptr/len)
env.host_background_submit:  func (i32, i32) -> void                 (interaction JSON ptr/len)
```

Slices are `(ptr, len)` and the glue copies the text/bytes out while the import runs. Every
import only records an effect in the current wasm call:

- `host_now_ns` -> `BigInt(Date.now()) * 1_000_000n` (the library provides `discord_http.HostClock`
  over it because 0.0.20's `Clock.Live.now`/`wall` return 0 on wasm and `sleep`/`zone_offset`
  do not link there).
- `host_store_put` / `host_store_delete` -> pending KV writes/deletes.
- `host_rest_request` -> queued outbound `fetch()` (method, URL, JSON body).
- `host_rest_request_auth` -> queued outbound `fetch()` with an `Authorization` header (used by
  `Rest.edit_message`/`delete_message`, `PATCH`/`DELETE /channels/{channel_id}/messages/{id}`).
- `host_rest_request_files` -> queued outbound `fetch()` with a `FormData` body (`payload_json`
  text + a `files[0]` `Blob` with `filename` and `content_type`) and an optional `Authorization`
  header (used by `Rest.edit_original_files`, `followup_files` and `edit_message_files`; one file
  per request, `files[0]`).
- `host_background_submit` -> queued background interaction JSON.

After the wasm call returns, the glue awaits the KV puts/deletes and the `fetch()` calls.
Because Workers KV and `fetch` are async and Blood wasm cannot await, the library's
`discord_http.Store.Host(preloaded)` returns the preloaded value from `get` (checking the record's
`expires_at_ns`), queues `put`/`delete`, `discord_http.Rest.Host` queues the REST request and answers
`true`, and `discord_http.Background.Host` queues `submit` and answers `true`. The library seam is
`discord_http.HostCalls`; the example's `HostBridge` layer implements it over the `Host` extern
service, and `package.blood` lists every `@export` and extern symbol in
`ffi: Ffi { symbols: [...]; common: Link { ld_flags: ["--allow-undefined"] } }`.

The `handle` config uses the demo public key
`6e7a1cdd29b0b78fd13af4c5598feff4ef2a97166e3ca6f2e4fbfccd80505bf1` (Ed25519 seed `[5u8; 32]`,
matching `discord_http.testkit`) and application id `222`. Replace `PUBLIC_KEY_HEX` and
`APPLICATION_ID` in `main.blood` for a real bot, rebuild, and keep the Node harness's signing
seed in sync if you keep using it.

## KV setup

`wrangler.toml` binds a KV namespace named `STORE` (the placeholder id
`00000000000000000000000000000000` must be replaced):

```sh
wrangler kv namespace create STORE
# copy the printed id into wrangler.toml [[kv_namespaces]] id
```

- KV keys are view keys (`interaction.id` for commands, the `custom_id` prefix for component
  and modal interactions).
- `expirationTtl` is `config.view_ttl_ns` converted to seconds (default 1 hour, minimum 60 s,
  which is Workers KV's minimum); `ttl_ns == 0` omits `expirationTtl`.
- KV is last-write-wins and eventually consistent; a click that reaches a different edge
  location right after the initial response may briefly see no state (answered with the expired
  text). For strongly consistent or serialized per-view state, implement `discord_http.Store` over a
  Durable Object (the library's `Store` service is the seam).

## Deploy with Wrangler

`wrangler` is not installed in this repository's environment; the wasm and glue are tested with
Node instead. To deploy on a machine with Wrangler:

```sh
cd examples/counter_workers
# build counter_workers.wasm as shown above
npx wrangler deploy
# or: npx wrangler dev workers/index.js --local
```

Wrangler bundles the `import wasmModule from "../counter_workers.wasm"` import as a
`WebAssembly.Module`, instantiates it once at module top level and calls `__wasm_call_ctors()`
once (both done by `createWorker` in `workers/glue.js`).

## Set the Interactions Endpoint URL

In the Discord Developer Portal, open your application's **General Information** and set
**Interactions Endpoint URL** to the deployed Worker URL (for example
`https://counter_workers.<your-subdomain>.workers.dev/`). Discord immediately sends a signed
PING (`{"type":1}`); the Worker answers `200 application/json` `{"type":1}` and Discord accepts
the endpoint. The endpoint must be `POST /` (the glue answers 405 for other methods and 404 for
other paths).

## Register the commands

```sh
cd examples/counter_workers
export DISCORD_APPLICATION_ID=...
export DISCORD_BOT_TOKEN=...
export DISCORD_GUILD_ID=...   # optional: guild commands are instant; without it, global commands
node workers/sync.mjs
```

`workers/sync.mjs` PUTs the manifest matching `CounterUi.manifest()` to
`https://discord.com/api/v10/applications/{application_id}/commands` (or
`/guilds/{guild_id}/commands`) with `Authorization: Bot <token>`, the library's
`User-Agent` and `Content-Type: application/json`.

## Local test harness

Build the wasm first, then:

```sh
cd examples/counter_workers
BLOOD_WASM_LD=/home/kyza/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/gcc-ld/wasm-ld \
  blood build counter_workers.main --target wasm32-unknown-unknown --emit cdylib -o counter_workers.wasm
node workers/test.mjs
```

The harness loads the real wasm with `createWorker`, provides the host imports through the
same glue used by `workers/index.js`, mocks KV with an async `Map` and replaces `fetch` with a
recorder, and signs requests with Node Web Crypto Ed25519. It covers:

- signed PING -> `200 {"type":1}`;
- signed `/counter start=5` -> type 4 components + KV put;
- signed button click (`1001:Increment`, a different interaction id) with preloaded KV state ->
  type 7 + updated KV state;
- no-op click -> type 6;
- modal open (type 9) + modal submit (type 7, renamed title);
- invalid signature -> 401 `invalid request signature`;
- missing and preloaded-but-expired state -> ephemeral `This interaction expired.`;
- background `/slow` -> type 5 immediately, then `ctx.waitUntil` runs `handle_background`, which
  writes KV and queues `PATCH /webhooks/222/tok/messages/@original` with the rendered view;
- `/upload` -> type 5 followup and a queued `POST /webhooks/222/tok` whose `FormData` body carries
  `payload_json` (with `attachments`) and `files[0]` (`pod_0.webp`, `image/webp`, bytes).

## Limits

- Cloudflare Workers CPU time: **10 ms per request on the Free plan**, **30 s per request by
  default (up to 5 min) on Paid**. Ed25519 verification is ~0.12 ms per call, so the Free
  limit is tight once JSON/view rendering and KV/fetch overhead are added; use Paid for
  production or keep views small.
- `ctx.waitUntil()` keeps the Worker alive for up to **30 s** after the response. Discord's
  interaction token stays valid for 15 minutes, but the deferred reply must be sent within 3
  seconds; the wasm answers type 5 immediately and the background PATCH runs under
  `waitUntil`.
- Subrequests (KV + fetch) are limited by the plan (50 on Free, 1000 on Paid; Workers paid
  subrequest limits per invocation) and KV's minimum `expirationTtl` is 60 seconds.
- `handle` answers `true` from `Rest.Host` before the async `fetch` runs, so a failed outbound
  PATCH/POST is logged by the glue (`counter_workers: <METHOD> <url> -> <status>`) rather than
  surfaced to Discord.
- Blood `std.sys.Clock.Live` returns 0 on wasm32-unknown-unknown in 0.0.20; always provide
  `std.sys.Clock = discord_http.HostClock` (the example does).
