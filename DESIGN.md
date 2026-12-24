# blood-discord-http — design

Settled decisions for a reactive Discord UI library in Blood. Discord contract facts come from
`github.com/discord/discord-api-docs` @ main (cloned 2026-12-23). Blood facts come from Blood
0.0.20 (`blood 0.0.20 (#46d1449e, store vintage #c0ae8ad1)`) and the probes in
`discord-research/`.

## Repo and layout

- Repo: `~/Projects/blood-discord-http`, default branch `trunk`.
  - `~/Documents/GitHub` does not exist on this box; `~/Projects` is where the git repos live.
- Library name: Blood package `discord_http` (repo `blood-discord-http`), named after Discord's
  "HTTP Interactions" mode (`BOT_HTTP_INTERACTIONS` user flag, `developers/platform/interactions.mdx`
  `## HTTP Interactions`). The code namespace is `discord_http`, matching the package name: a
  fetched external Blood package's public items must be declared in a namespace matching the
  package name (a package `discord_http` declaring public items in `namespace discord` is
  rejected by `blood check` in a consumer).
- `workspace.blood` members:
  - `discord/` — the library package `discord_http` (core models, Ed25519, reactive runtime,
    View/Components V2 builders, multipart encoder, Store, testkit, native `pkg/http` adapter,
    Workers wasm adapter).
  - `examples/counter/` — native example bot (`counter_bot`): counter buttons, poll buttons,
    modal (rename), autocomplete, `background: true` slow command.
  - `examples/counter_workers/` — wasm package `counter_workers` (exports `handle`), `workers/`
    JS glue + `wrangler.toml`.
- Gates: `blood check`, `blood test`, `blood lint`; wasm build via
  `BLOOD_WASM_LD=.../wasm-ld blood build ... --target wasm32-unknown-unknown --emit cdylib`.
- Library errors go through `std.Log`; no `dbg` in library code.
- Follow `blood guide naming` (e.g. `Context` not `Ctx`, `Options`/`Config` spelled out).

## Discord protocol contract (no gateway)

- Interactions arrive only as HTTPS POSTs to the Interactions Endpoint URL; gateway and HTTP
  delivery are mutually exclusive (`receiving-and-responding.mdx` lines 221-231).
- Verify `X-Signature-Ed25519` (hex) and `X-Signature-Timestamp` as Ed25519 over
  `timestamp ++ raw body` with the application public key. Invalid -> HTTP 401
  (`overview.mdx` lines 71-137, 211). Discord sends fake invalid signatures during checks.
- PING: body `{"type":1}` -> HTTP 200 `{"type":1}` with a valid `Content-Type`
  (`application/json`).
- Initial response must be sent within 3 seconds of receiving the event; the interaction token
  stays valid for 15 minutes for edit/followup (`receiving-and-responding.mdx` line 352).
- Two ways to answer: inline HTTP 200 + Interaction Response JSON, or POST
  `/interactions/{id}/{token}/callback` and answer the endpoint POST with 202 and no body
  (lines 331-376).
- Interaction objects/types: PING 1, APPLICATION_COMMAND 2, MESSAGE_COMPONENT 3,
  APPLICATION_COMMAND_AUTOCOMPLETE 4, MODAL_SUBMIT 5 (lines 56-62). Command data has `name`,
  `type`, `options`, `resolved`, `target_id`; component data has `custom_id`, `component_type`,
  `values?`, `resolved?`; modal submit data has `custom_id`, `components`, `resolved?`
  (lines 106-145).
- Callback types used: PONG 1, CHANNEL_MESSAGE_WITH_SOURCE 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE 5, DEFERRED_UPDATE_MESSAGE 6, UPDATE_MESSAGE 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT 8, MODAL 9 (lines 269-283).
  - Update/defer-update/modal only valid on component/modal interactions.
  - Update type 6 is the no-op ACK for a component: "ACK an interaction and edit the original
    message later; the user does not see a loading state" (line 274).
  - Deferred type 5 accepts only `EPHEMERAL`; `IS_COMPONENTS_V2` on a deferred message must be
    set through edit-original (line 305).
- Message flags: `EPHEMERAL = 1 << 6 = 64`, `IS_COMPONENTS_V2 = 1 << 15 = 32768`
  (`resources/message.mdx` lines 151-161).
- Components V2 is the only component system emitted (`flags` always includes 32768 when
  components are sent). Legacy Action Rows are not emitted.
  - Component types: Action Row 1, Button 2, String Select 3, Text Input 4, User Select 5,
    Role Select 6, Mentionable Select 7, Channel Select 8, Section 9, Text Display 10,
    Thumbnail 11, Media Gallery 12, File 13, Separator 14, Container 17, Label 18, File
    Upload 19, Radio Group 21, Checkbox Group 22, Checkbox 23, Collapsible 24, Overflow Menu 25,
    Menu Action Item 26, Color Picker 28.
  - `custom_id` is 1-100 chars and unique per component on a message (`components/reference.mdx`
    lines 81-89).
  - Limits: 40 total components per message (line 18); 4000 chars total Text Display content
    (line 1582); Action Row up to 5 buttons/overflow menus or one select (line 112); Section 1-3
    Text Displays + accessory (lines 1512-1529); Collapsible 1-10 items, never inside another
    Collapsible (lines 2046-2049); Overflow Menu 1-8 groups, max 8 Menu Action Items (line 2651);
    select menus max 25 options, min/max values 0-25 (lines 306-309); modal 1-5 top-level
    components (`receiving-and-responding.mdx` line 323); Label label <=45 chars, description <=100
    (lines 2141-2142); Button label <=80, url <=512.
- Command metadata (`application-commands.mdx`): command types CHAT_INPUT 1, USER 2,
  MESSAGE 3, PRIMARY_ENTRY_POINT 4; option types SUB_COMMAND 1, SUB_COMMAND_GROUP 2, STRING 3,
  INTEGER 4, BOOLEAN 5, USER 6, CHANNEL 7, ROLE 8, MENTIONABLE 9, NUMBER 10, ATTACHMENT 11;
  name regex `^[-_\u02BC\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$` lowercase (line 49);
  description 1-100; options max 25; choices max 25; required options must be listed before
  optional ones (lines 95-97); max 100 global CHAT_INPUT / 15 USER / 15 MESSAGE; 200 command
  creates/day/guild (lines 198-209); POST upserts by name; PUT bulk overwrite replaces all
  command types (lines 1298-1305); guild commands instant, global commands use read-repair
  (line 215, 275).
- Registration endpoints: `PUT /applications/{application.id}/commands` and
  `PUT /applications/{application.id}/guilds/{guild.id}/commands`.
- REST: base `https://discord.com/api/v10`, `Authorization: Bot <token>`,
  `User-Agent: DiscordBot ($url, $versionNumber)`, `Content-Type: application/json`
  (`reference.mdx` lines 12-22, 109-135, 236-252).
  - File uploads: `multipart/form-data` (`payload_json` = application/json part, `files[n]` parts
    with `filename` in `Content-Disposition`; payload `attachments` array maps index -> file).
- Outbound calls (all four in scope):
  - registration/sync (bulk overwrite global + guild)
  - edit/delete original response, create/edit/delete followups via the 15-minute interaction
    token (`/webhooks/{application_id}/{interaction_token}/messages/@original`, `POST
    /webhooks/{application_id}/{interaction_token}`, `/messages/{message_id}`)
  - edit/delete the view's message with the bot token after the interaction token expires:
    `PATCH/DELETE /channels/{channel.id}/messages/{message.id}` (`Authorization: Bot <token>`,
    `User-Agent: DiscordBot (...)`; implemented as `Rest.edit_message`, `Rest.delete_message`
    and `Rest.edit_message_files`)
  - rate-limit aware REST: honor `X-RateLimit-Limit/Remaining/Reset/Reset-After/Bucket`, retry
    429 using `Retry-After` / `retry_after`, global 50 req/s per bot, interaction endpoints are
    exempt from the bot global limit (`topics/rate-limits.mdx` lines 122-142;
    `receiving-and-responding.mdx` line 438).

## Blood constraints and verified facts

- Closures are second-class: cannot be stored in a local or field, only passed as literals
  (`docs/guide/language.md:43`; error `second_class_closure`).
- `dyn Trait` is refused: use a closed enum, generic `<T: Trait>`, or service + layer
  (`compiler/ir/diag.blood:528`).
- Custom derives: `@deriver(f, attrs: T, uses: [...], outputs: [...])` over `std.meta` + `quote`.
  - Derive trait must be **empty** (no methods); `outputs:` must not contain `default`.
  - Operation attributes can use any marker trait name; parameter attributes must use the
    deriving trait's name or the `attr_owner` trait's name, and are validated against `attrs:`.
  - A 165-line skeleton works; cold `blood check` 0.249 s; default `@budget` 50,000,000 steps.
  - `blood test` can pass while `blood check` fails; always run both.
  - Report: `discord-research/blood-derive-probe.md`.
- JSON: `@derive(std.Json)`; absent key takes the field's declaration / `Option.None`; unknown
  fields ignored unless `deny_unknown_fields: true` (`std/meta/json.blood` lines 2-6;
  `std.sig:1857`). `std.json.Cursor` and `std.json.Value` exist for dynamic data.
- Ed25519 verify: `std.crypto.ed25519_verify_bytes(key: [u8; 32], message: [u8],
  signature: [u8]) -> std.crypto.SignatureCheck { Valid, Invalid }`; hex via
  `std.enc.hex_decode(s, mut out) -> u64 fails { std.Malformed }` or `std.enc.hex_decode_vec`.
  `std.crypto` is marked EARLY PRE-ALPHA and UNAUDITED (`std/crypto/ed25519.blood` lines 1-17).
- HTTP server: `pkg/http` `http.App` layer (`routes(mut b: http.RouterBuilder)`,
  `handle(mut req: http.Request) -> http.Response`) or `@derive(http.Api)` service;
  `http.serve(port)` binds 127.0.0.1, `http.ServeOptions { addr: http.ANY_ADDR }`;
  `http.Config.max_body` default 1,048,576; `http.Response.json(status, value)` sets
  `content_type: "application/json"` (`pkg/http/README.md`, `pkg/http/app/routes.blood:257`,
  `pkg.sig` lines 4751-4804, 4818-4822, 5232).
- Request access: `http.Request.header(req, name) -> Option<str>`,
  `http.Request.body_bytes(req) -> [u8]`, `http.Request.json<T>(req) -> T fails { http.Answered }`
  (`pkg.sig` lines 4537-4551).
- Tests: `http.call(.Post, "/", headers, body) -> http.Response needs { App }`
  (`pkg/http/app/app.blood:464`); `http.Call.Loopback`; `TestReq` / `call_req` in
  `pkg/http/app/testkit.blood`.
- HTTP client: `http.Client` service; `http.Client.Host` bundle =
  `{ std.sys.Host, std.tasks.PoolTasks, http.DnsLookup, http.Client.Live }`
  (`pkg/http/client/live.blood:865`); `ClientRequest.post(url).with_header(...).with_json<T>(v)`;
  `http.Client.execute(req) -> ClientResponse needs { Client } fails { ClientError }`;
  `http.Client.Stub(.empty())` + `http.ClientStubCtrl` for tests.
- `pkg/http` has no multipart/form-data encoder (grep over `form.blood`, `encode.blood`, client:
  none), so `discord/multipart.blood` implements RFC 7578 encoding in pure Blood (`FileUpload`,
  `multipart_boundary`, `encode_multipart_form`) for file uploads.
- TLS: `pkg/tls` and `pkg/http/tls` are early pre-alpha/unaudited; server TLS only HTTP/1.1.
  Native deployments use a reverse proxy / tunnel (e.g. cloudflared) or accept the unaudited
  `BoundServer.run_tls*`.
- Background work:
  - `http.App` layer can declare `needs { std.tasks.Tasks }`; a `scope` inside `handle` joins
    before `handle` returns. Background work must fork in a `scope` outside the request (in
    `discord_http.serve`), not inside the handler's scope.
  - Implemented as `discord_http.Background` (`discord/background.blood`): `submit(BackgroundJob) ->
    bool` (non-blocking, false when full or closed), `take() -> BackgroundJob fails {
    BackgroundClosed }` (blocks, wakes on close), `close()`. `Background.Memory` is a bounded
    `std.sync.Channel<BackgroundJob>` (`DEFAULT_BACKGROUND_CAPACITY = 256`), safe across
    `PoolTasks` forks, torn down with `defer` draining the linear channel. `BackgroundJob {
    interaction_json }` carries the raw interaction request body. `BackgroundHandler.run(job)` is
    implemented by the generated `{T}.Background` layer. `DEFAULT_BACKGROUND_WORKERS = 4`.
  - `discord_http.serve` / `discord_http.serve_with` (`discord/serve.blood`) open a `scope`, fork one
    worker per configured worker running `Background.take()` -> `BackgroundHandler.run(job)`
    (break on `BackgroundClosed`), `defer` closes the queue and joins every worker, then runs
    `http.serve_with`. `serve_with` takes `ServeOptions { addr, workers, drain_ms, sync }`;
    `ServeOptions.sync: Option<SyncOptions { config, manifest_json, scope }>` runs `discord_http.sync`
    before serving, logging a failure without aborting.
  - `PoolTasks` needs `.Scheduler` capability on external deps; on wasm32 `Tasks.width() == 1`
    and `PoolTasks` runs inline. Worker-visible services holding state should be `shareable` with
    `Atomic`/`Mutex`/`Shared` state; plain services without layer state still work in raw forks
    (verified in the probe).
  - Probe caveat: 0.0.20 accepts non-`shareable` layer state from a worker fork, so thread
    safety still depends on using `Atomic`/`Mutex`/`Shared`; always close the channel before
    joining a worker blocked in `recv`.
  - Observed in Blood 0.0.20: `http.serve_with` with `tick_ms: None` blocks in its reactor wait
    and does not return when the enclosing task scope is cancelled (`while !r.is_drained()` in
    `pkg/http/server/app_service.blood` at the locked commit); use signals or a tick returning
    `TickAction.Stop` for graceful server stop. Tests for `serve`/`serve_with` therefore assert
    sync and worker startup/teardown via a failing `std.sys.Net.listen` instead of a blocking
    loop.
  - Report: `discord-research/blood-bg-probe.md`.
- View/memo probes: `memo<K>(key: K, build: () -> Vec<u64>)` accepts `{ => ... }` closure
  literals capturing locals; `std.sync.Mutex<Map<str, Vec<u64>>>` works in a layer;
  `fn button<E: Event>(label: str, event: E)` works with enum values; `@derive(discord_http.Event)`
  works on a user enum using `outputs: ["default"]` and `Item.Impl` (a trait method takes a
  named `Self` parameter, and can return `Option<Self>` for `decode`); `@derive(std.Json)` enum
  shape: unit variant -> `"Inc"`, payload variant -> `{"Pick":{"values":["a","b"]}}`,
  `Option.None` -> `null`, `@std.Json(omit_empty: true)` omits `None` keys; deriver can read
  `op.sig.return_type` via `std.meta.ty_node(s, ty)` / `std.meta.def_info(s, def).path`.
  Static trait dispatch (`fn call_view<S: Ui>(ctx: Context, state: S) -> str { Ui.view(ctx, state) }`) and
  `Update<Self>` as a trait method return work; a `Ui` impl method cannot declare `needs` or
  `fails` (compiler: "impl method `update` cannot declare `needs`; traits are strictly pure"),
  so the interaction Context is passed as the first parameter instead.
  Report: `discord-research/blood-view-probe.md`.
- WASM (Workers):
  - Build: `BLOOD_WASM_LD=.../wasm-ld blood build <pkg>.main --target wasm32-unknown-unknown --emit cdylib -o <pkg>.wasm`.
    `wasm-ld` is not on PATH; use
    `/home/kyza/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/gcc-ld/wasm-ld`.
  - Export ABI: `@export("handle") pub fn handle(headers: [u8], body: [u8], mut out: [u8]) -> u32`
    (wasm `(i32,i32,i32,i32,i32,i32) -> i32`); returns bytes written, or the needed size when
    `out` is too small (two-call). No returned slices, no pointer ownership.
  - Host imports: `extern service` + `ffi.symbols` + `ffi.common: Link { ld_flags: ["--allow-undefined"] }`;
    e.g. `shareable extern service Host { fn host_fetch(ptr: u32, len: u32) -> i32 = "host_fetch"; fn host_now_ns() -> u64 = "host_now_ns"; }`.
    The host import can return a pointer into wasm memory (host calls `blood_alloc`).
  - JS sees `u32` as signed Number (`x >>> 0`), `u64` as `BigInt`; `memory.grow` invalidates views;
    call `__wasm_call_ctors()` once; `blood_alloc(n, 16)` / `blood_free(p, n)`; no mutable
    globals; `@repr(C)` return structs with `Ptr` sizes are unreliable — use plain `u32` fields.
  - Installed 0.0.20 `std.sys.Clock.Live.now/wall` return 0 on wasm32-unknown-unknown;
    `sleep`/`zone_offset` fail to link (`usleep`, `localtime_r`). Provide a `HostClock` layer over
    a host import.
  - JSON+Ed25519 wasm: 347,263 B raw / 108,099 B `gzip -9 -n` (283,395 B with `--opt z`);
    verify ~0.116-0.122 ms/call, JSON decode 35-176 B body ~0.00016-0.00022 ms/call.
  - Cloudflare: Workers single-threaded ("Threading is not possible in Workers"), Wasm bundled
    by Wrangler, `ctx.waitUntil()` extends work up to 30 s after response; Free 100,000 req/day,
    10 ms CPU/request, 128 MB; Paid 30 s CPU default (5 min max), 10,000 subrequests.
  - Report: `discord-research/blood-workers-probe.md`.
- Ambient context: mechanism = `discord_http.Session` service (`current()`, `enter(move ctx)`,
  `leave()`) + `discord_http.context()` free function. `discord_http.Session.Jobs` is a root-provided layer
  holding a `std.sync.Mutex<std.Map<u64, Context>>` keyed by `std.tasks.job_id()`; the generated
  `App` layer calls `Session.enter(move ctx)` and `defer Session.leave()` around the dispatch, and
  user implementation layers are root-provided with `needs { discord_http.Session }`.
  - Blood resolves a layer's needs only against providers below its slot
    (`compiler/check/service.blood:37` `provider_index`, `:355` `service_evidence_via`), so a
    nested `provide` cannot rebind a root-provided user layer; `Session.Jobs` avoids rebinding.
  - `Session.Jobs` must be provided at or above both the user layer and `App` (order inside one
    `provide` block does not matter; an outer `provide` works).
  - Verified in `/home/kyza/.hermes/profiles/coder/cache/scratch/blood-session-jobs-probe`:
    800 concurrent PoolTasks forks (100 waves x 8) saw 800 distinct non-zero job ids, 0
    duplicates, peak 8 active; each fork's `Session.current()` matched its own context after
    `std.tasks.sleep(1ms)`; `defer Session.leave()` ran on normal, early and `fails` returns;
    wasm32-unknown-unknown `std.tasks.job_id()` returns stable non-zero `1`.
    Reports: `discord-research/blood-ambient-probe.md` and
    `discord-research/blood-session-jobs-probe.md`.

## Library surface

### Types

- `discord_http.PublicKey` — parse hex; `verify(signature_hex, timestamp, body) -> bool`.
- `discord_http.Interaction` — typed decode of the Interaction object (id, application_id, type,
  token, data, guild_id, channel_id, member, user, message, locale, guild_locale,
  app_permissions, context, authorizing_integration_owners, attachment_size_limit,
  entitlements). Unknown fields ignored. Data variants: `Command`, `Component`, `ModalSubmit`,
  `Autocomplete` (plus resolved data).
- `discord_http.Context` — request-scoped view of the current interaction: interaction_id,
  application_id, user/member, guild_id, channel_id, message_id, locale, guild_locale,
  app_permissions, raw `discord_http.Interaction`. Read via `discord_http.context()` (needs
  `discord_http.Session`) in command methods, or received as `ctx` by `Ui.view` / `Ui.update`.
- `discord_http.Session` — service: `fn current() -> discord_http.Context`.
- `discord_http.Reply` / `discord_http.InteractionResponse` — `{type, data}` covering PONG 1, message 4,
  defer message 5, defer update 6, update message 7, autocomplete 8, modal 9. Reply helpers
  like `discord_http.Reply.text("...")`, `.ephemeral()`, `.modal(...)`, `.choices([...])`,
  `.with_file(file)`. `MessageData { content, flags, components, embeds, files }`; `files` are
  serialized as `attachments` (`id`, `filename`, optional `description`) and `Reply.to_response()`
  switches to `200 multipart/form-data; boundary=<boundary>` (via `encode_multipart_form`) when
  files are present, while `Reply.to_json()` stays JSON. `Reply.files(reply)` reads the files;
  `view_reply_with_files(view, view_key, files)` builds a view reply with files.
- `discord_http.FileUpload { filename, description, content_type, data }` — one uploaded file;
  `discord_http.encode_multipart_form(payload_json, files) -> (content_type, Vec<u8>)` and
  `discord_http.multipart_boundary(payload_json, files) -> str` (deterministic base
  `----blood-discord-http-boundary`, appending digits until absent from the payload and every
  file's filename/content type/data; CRLF-separated parts; final `--boundary--\r\n`).
- `discord_http.Rest` — `edit_original`, `followup`, `delete_original`, `edit_original_files`,
  `followup_files`, `edit_message`, `delete_message`, `edit_message_files`; all return `bool`.
  `Rest.Http` uses `http.Client` (URL helpers `rest_webhook_url`, `rest_original_url`,
  `rest_channel_message_url`); `Rest.Host` queues through `HostCalls`.
- `discord_http.View` — Components V2 builder. Components: Action Row, Button, String Select, User
  Select, Role Select, Mentionable Select, Channel Select, Section, Text Display, Thumbnail,
  Media Gallery, File, Separator, Container, Collapsible, Overflow Menu, Menu Action Item.
  Modal components: Label, Text Input, String Select, User/Role/Mentionable/Channel Select,
  File Upload, Radio Group, Checkbox Group, Checkbox, Color Picker.
  - Every interactive component takes a typed event value.
  - `view.memo(key, { => subview })` caches rendered components by key.
  - `discord_http.raw_component(json: str)` escape hatch.
  - `view.validate() -> Vec<discord_http.Violation>`.
  - `discord_http.RawEvent { custom_id, component_type, values, resolved_json }`.
- `discord_http.Ui` — the per-UI contract (`discord/ui.blood`): `fn view(ctx: discord_http.Context, state: Self) -> discord_http.View`
  and `fn update(ctx: discord_http.Context, state: Self, input: discord_http.EventInput) -> discord_http.Update<Self>`.
  Every UI state type implements it (plus `std.Json`); generic helpers `discord_http.ui_view<S: Ui>(ctx, state)`
  and `discord_http.ui_update<S: Ui>(ctx, state, input)` are what the generated code calls. `ctx` is built from the
  interaction being handled (`Context.from_interaction(interaction)`), so command views see the invoker, component/modal
  updates see the clicker/submitter, and background views see the queued interaction. Impl
  methods are pure (Blood refuses `needs` on impl methods), so they cannot call services.
- `discord_http.EventInput` — the payload handed to `Ui.update`: `{ custom_id, code, component_type,
  values, resolved_json, fields }`; `code` is the part of `custom_id` after its first `:`.
- `discord_http.Update<S>` — effects returned by `update` (and command methods where accepted):
  - `Render { state: S }` — re-render the view (update message or initial reply).
  - `OpenModal { state: S, modal: discord_http.Modal }` — respond type 9.
  - `Reply { state: S, reply: discord_http.Reply }` — respond with an additional/new message
    (optionally ephemeral).
  - `Followup { state: S, message: discord_http.Message }` — send a followup via the interaction token.
  - `Deactivate { state: S }` — re-render with all interactive components disabled, then drop the
    view state.
- `discord_http.Store` — service: `load(key) -> Option<str>`, `save(key, value, ttl_ns)`,
  `delete(key)`. Record stores serialized state, the UI type tag (`ui`), memo keys/cache, last
  rendered hash, expiry, message id, channel id. Layers:
  - `discord_http.Store.Memory` — native default (in-process).
  - `discord_http.Store.Kv` — Cloudflare Workers KV (glue does the async KV calls around wasm).
  - `discord_http.Store.DurableObject` — Cloudflare Durable Object (SQLite-backed, one serialized
    actor; recommended for stateful views on Workers).
  - App-owned layer: any Blood implementation of the service (e.g. SQLite, Postgres).
  - TTL: configurable, default 1 hour idle. Native uses a per-key Mutex for load/update/save;
    Durable Object serializes; KV is last-write-wins.
- `discord_http.Config` — public key (hex), application id, bot token, endpoint path (default `/`),
  view TTL, strings. Sync settings moved to `discord_http.ServeOptions.sync` (`SyncOptions { config,
  manifest_json, scope }`). `discord_http.Config.from_env()` reads `DISCORD_PUBLIC_KEY` (required,
  64 hex), `DISCORD_APPLICATION_ID` (required, non-empty) and `DISCORD_BOT_TOKEN` (optional,
  default `""`); `DISCORD_GUILD_ID` is read by `discord_http.run`.
  - `Config.from_toml(text)` / `Config.from_json(text)` / `Config.from_file(path)` (TOML by
    default, JSON for `.json`; `needs { std.sys.Fs }`) read a config file: `public_key` (64 hex,
    required), `application_id` (non-empty, required), `bot_token` (default `""`), `endpoint_path`
    (default `"/"`), `view_ttl_ns` (default `DEFAULT_TTL_NS`), optional `strings` table/object;
    unknown keys ignored, wrong types `InvalidField`.
  - `discord_http.ConfigError` = `Missing { name }`, `InvalidPublicKey { reason }`,
    `MalformedToml { reason }`, `MalformedJson { reason }`, `InvalidField { name, reason }`, all
    with `describe()`.
  - `discord_http.Settings` service (`discord/settings.blood`): `current() -> Config`, read by
    `discord_http.config() -> Config needs { Settings }`. Layers: `Settings.Fixed(move config)`,
    `Settings.Env` (`needs { std.sys.Env } fails { ConfigError }`), `Settings.Toml(move text)`,
    `Settings.Json(move text)` (both `fails { ConfigError }`), `Settings.File(move path)`
    (`needs { std.sys.Fs } fails { ConfigError, std.sys.IoError, std.Malformed }`). Each layer
    loads its config once at provide time (a layer `let` step). `discord_http.Defaults` does NOT
    include a Settings layer; the root `provide` supplies one.
- `discord_http.Strings` — every library-generated string, default English, overridable (for a
  localization library). Includes expired-click text, handler failure text, unknown command,
  view violation, etc.
- `discord_http.BackgroundJob { interaction_json }` — one queued background command (the raw
  interaction request body).
- `discord_http.BackgroundClosed {}` — failure of `Background.take` once the queue is closed and
  drained.
- `discord_http.Background` — service: `submit(job: BackgroundJob) -> bool`, `take() ->
  BackgroundJob fails { BackgroundClosed }`, `close()`. `discord_http.Background.Memory` is the
  bounded in-process `Channel` layer; `discord_http.DEFAULT_BACKGROUND_WORKERS = 4`, `discord_http.
  DEFAULT_BACKGROUND_CAPACITY = 256`.
- `discord_http.BackgroundHandler` — service: `run(job: BackgroundJob)`; implemented by the generated
  `{T}.Background` layer.
- `discord_http.Scope { Global, Guild { id } }` — command registration scope. `discord_http.BOT_USER_AGENT
  = "DiscordBot (https://github.com/kyza/blood-discord-http, 0.1.0)"`. `discord_http.sync(config,
  manifest_json, scope) -> bool needs { http.Client }`.
- `discord_http.SyncOptions { config, manifest_json, scope }`, `discord_http.ServeOptions { addr, workers,
  drain_ms, sync }`, `discord_http.serve(port)`, `discord_http.serve_with(port, options)`.

### Localization (compile-time where possible)

- Blood has no localization package today; the localization library is a separate, framework-
  agnostic Blood project (usable in native GUI too) and the Discord library only consumes it.
- Compile-time pieces Blood supports (verified):
  - `const` evaluates pure functions at comptime and can hold `Vec`/`Map`/structs:
    `const X: Vec<u64> = make()` and `const CATALOG: Map<str, str> = make_map()` both compiled
    and passed tests.
  - `assert` inside a const is a compile error when the const is evaluated:
    `blood build` and `blood test` report
    `[expand] rejected invalid_const_expression: assertion_failed (cprobe:cprobe.CHECKED)`;
    `blood check` is lazy and still prints `ok: check`.
  - `match` is exhaustive over closed enums (`docs/guide/language.md:24`), so a
    `fn text(locale: Locale, key: Key) -> str` cannot compile with a missing locale/key pair.
  - `@derive` runs at comptime and can refuse with `std.meta.Refused`; it can validate
    manifest strings (command names 1-32 chars with Discord's regex, descriptions 1-100,
    choice names 1-100, and localization dictionaries: `application-commands.mdx` lines 61-63,
    1112-1138).
- Not compile-time for dynamic views: a deriver sees only `DefShape.Fn { sig, doc }`
  (`std/meta.blood:262`), not bodies, and the rendered text depends on runtime state and
  interpolated values. Discord limit checks on the rendered view (40 components, 4000 chars
  total Text Display, button label 80, Label 45, etc.) stay in runtime
  `discord_http.View.validate()`, which is also callable from tests.
- Static strings and templates CAN be length-checked at compile time by the
  localization library with const `assert`s over its catalogs (e.g. every locale's string for a
  key <= a per-key max length), using the same Discord limits.
- Integration hooks in the Discord library: `discord_http.Context.locale` and `guild_locale` from the
  interaction payload; `discord_http.Strings` as plain data that can be built from a `const`;
  optional per-locale manifest functions (`name_localizations`, `description_localizations`).

### Derive: `@derive(discord_http.Commands)` on a `service`

```blood
@derive(discord_http.Commands)
pub service CounterUi {
    @discord_http.command(description: "Start a counter")
    fn counter(start: i64) -> Counter

    @discord_http.command(description: "Fix embeds", background: true)
    fn fix(url: str) -> Counter

    @discord_http.command(description: "Poll")
    fn poll(question: str) -> Poll

    @discord_http.command(description: "Weather")
    fn weather(@discord_http.option.Option(description: "City", autocomplete: "city") city: str) -> Counter

    @discord_http.autocomplete
    fn city(query: str) -> Vec<discord_http.Choice>

    @discord_http.user_command
    fn inspect(target: discord_http.User) -> discord_http.Update<Counter>

    @discord_http.message_command
    fn quote(target: discord_http.Message) -> discord_http.Update<Counter>
}
```

Each UI type implements the `discord_http.Ui` trait next to its `std.Json` derive:

```blood
impl discord_http.Ui for Counter {
    fn view(ctx: discord_http.Context, state: Counter) -> discord_http.View { ... }
    fn update(ctx: discord_http.Context, state: Counter, input: discord_http.EventInput) -> discord_http.Update<Counter> {
        match CounterEvent.decode(input.code, input) { ... }
    }
}
```

Implementation layer:

```blood
layer CounterLive: CounterUi needs { discord_http.Session } {
    ...
}
```

- Per-UI architecture: there is no single `State`/`view`/`update` per service. Each command
  returns a named UI type `S` (or `discord_http.Update<S>`) where `S: discord_http.Ui + std.Json`.
  The deriver collects the distinct UI types across all commands (deduped by definition) and
  assigns each a stable tag = its full type path (`std.meta.def_info(s, def).path`, e.g.
  `my_bot.Counter`). The tag is stored in `ViewRecord.ui` (`discord/record.blood`, JSON field `ui`).
  Two commands may share one UI type; two different UI types never share a tag (the tag is the
  def's path).
- Runtime dispatch: a command interaction runs the command, stores the record with `ui = <tag>`,
  renders via `discord_http.ui_view(ctx, state)` with `ctx = Context.from_interaction(interaction)`,
  validates and responds type 4 (or applies the
  `Update` effect through `discord_http.apply_ui_update`). On MESSAGE_COMPONENT / MODAL_SUBMIT the
  runtime builds the `EventInput` (`discord_http.component_event_input` /
  `modal_event_input`) and `ctx`, loads the record (`discord_http.load_input_record`), matches
  `record.ui` to a UI type, decodes `record.state_json` into it, calls
  `discord_http.ui_update(ctx, state, input)` and applies the returned `Update<S>` with the existing
  generic helpers (`apply_render`, `apply_deactivate`, `apply_modal`, `apply_reply`,
  `apply_followup`), each building `ctx` from the interaction for its `ui_view` call. Missing/expired record -> ephemeral `config.strings.expired`; unknown `ui`
  tag -> ephemeral `config.strings.unknown_command`; undecodable `state_json` -> ephemeral
  `config.strings.failed`.
- `@discord_http.Event`: the trait has `code(a: Self) -> str` and
  `decode(code: str, input: discord_http.EventInput) -> Option<Self>`; the deriver in
  `discord/event.blood` generates both, filling `str`, `i64`, `bool` and `Vec<str>` fields from
  the `EventInput` and falling back to a single `discord_http.RawEvent` field variant for unknown
  codes (`None` without one). Unsupported field types are refused at compile time.
- Parameter type mapping: `str` -> STRING, `i64` -> INTEGER, `f64` -> NUMBER, `bool` -> BOOLEAN,
  `discord_http.User` -> USER, `discord_http.Channel` -> CHANNEL, `discord_http.Role` -> ROLE,
  `discord_http.Mentionable` -> MENTIONABLE, `discord_http.Attachment` -> ATTACHMENT.
  `Option<T>` -> optional (`required: false`, default `None`).
  An enum parameter becomes choices.
- Metadata attributes: `@discord_http.option.Option(description: ..., min: ..., max: ...,
  min_length: ..., max_length: ..., autocomplete: ...)` on params;
  `@discord_http.command(description: ..., name: ..., group: ..., integration_types: "1",
  contexts: "0,1,2")` on methods (plus `background`, `ephemeral` flags; `user_command` and
  `message_command` also accept `integration_types`/`contexts`).
  - `integration_types` is a comma-separated list of `0` (GUILD_INSTALL) / `1` (USER_INSTALL);
    `contexts` is a comma-separated list of `0` (GUILD) / `1` (BOT_DM) / `2` (PRIVATE_CHANNEL).
    Each is emitted as an integer JSON array on the command when present and omitted otherwise;
    invalid/empty/out-of-range values are refused at compile time (`std.meta.Refused`). For a
    user-install-only app: `integration_types: "1", contexts: "0,1,2"`. Grouped subcommands apply
    the attributes to the top-level group object (taken from the group's first subcommand).
- Subcommands/subcommand groups via `group`/name.
- `@discord_http.autocomplete fn city(query: str) -> Vec<discord_http.Choice>` linked from an option by
  `@discord_http.option.Option(autocomplete: "city")`. Autocomplete sends type 8 with at most 25 choices.
- Context menus: `@discord_http.user_command fn inspect(target: discord_http.User) -> ...` and
  `@discord_http.message_command fn quote(target: discord_http.Message) -> ...` return a UI type or
  `Update<UI type>`.
- No `@discord_http.render` / `@discord_http.update` marker attributes: the `view`/`update`
  methods live in the `Ui` trait implementation of each state type.
- Deriver validates at compile time with `std.meta.Refused` -> compile error: names,
  descriptions, option/choice counts, required-before-optional, subcommand nesting, supported
  param types, duplicate names, at least one command method, and every command's return type
  being a named UI type `S` or `discord_http.Update<S>` (never a primitive, `discord_http.Update`
  itself, or another generic). The compiler enforces `S: discord_http.Ui` and `S: std.Json` at
  the generated `discord_http.ui_view<S>(ctx, state)` / `discord_http.ui_update<S>(ctx, state, input)` calls. (The compiler does
  not validate op attribute keys, so the deriver does.)
- Generated items (in `{T}` namespace): `{T}.manifest() -> str` (registration JSON),
  `{T}.is_background_command(interaction) -> bool`, `{T}.background_ephemeral(interaction) -> bool`,
  `{T}.dispatch_autocomplete(interaction)`, `{T}.dispatch_component(interaction, config)`,
  `{T}.dispatch_command(interaction, config)`, `{T}.dispatch_background(interaction, config)`,
  `{T}.route(interaction, config)`, `{T}.sync(scope) -> bool`
  (`discord_http.sync(discord_http.config(), {T}.manifest(), scope)`; needs `http.Client`,
  `discord_http.Settings`), `{T}.run(port: u16) -> u8` (`discord_http.run(discord_http.config(),
  {T}.manifest(), port)`; needs `discord_http.Settings` plus the runtime services),
  `layer {T}.Background: discord_http.BackgroundHandler needs { {T}, discord_http.Session,
  discord_http.Store, discord_http.Rest, std.sys.Clock, std.Log, discord_http.Settings }`, and
  `layer {T}.App: http.App needs { {T}, discord_http.Session, discord_http.Store,
  discord_http.Rest, discord_http.Background, std.sys.Clock, std.Log, discord_http.Settings }`.
  The old single-state helpers (`view_of`, `validate`, `view_outcome`, `invoke_update`,
  `decode_event`, `apply_update`) are gone; tests call `discord_http.ui_view(ctx, state)` and
  `discord_http.ui_view(ctx, state).validate(view_key)` directly.
- `background: true` on a command: `{T}.App`'s handler submits `BackgroundJob { interaction_json:
  raw body }` to `discord_http.Background` and immediately answers type 5 (`DEFERRED_CHANNEL_MESSAGE_
  WITH_SOURCE`, with `EPHEMERAL` only when the command has `ephemeral: true`); if the queue is
  full or closed it answers ephemeral `config.strings.failed`. `{T}.Background.run(job)` decodes
  the Interaction, enters/leaves `discord_http.Session`, dispatches the command method through
  `{T}.dispatch_background`, renders with `discord_http.background_render` for `State`/`Update.Render`
  (or `background_apply_update`), validates with `interaction.id` as view key, saves the view
  record tagged with the UI type, and calls
  `discord_http.Rest.edit_original(config.application_id, interaction.token, payload_json)` with
  `{"flags":32768,"components":[...]}` (IS_COMPONENTS_V2 only — edit-original accepts only
  SUPPRESS_EMBEDS and IS_COMPONENTS_V2, never EPHEMERAL). Handler failure edits with
  `config.strings.failed`; invalid view logs violations and edits with
  `config.strings.invalid_view`; unknown command edits with `config.strings.unknown_command`.
  Error edits include `"flags":64` when the deferred reply was ephemeral. `Update.OpenModal`,
  `.Reply` and `.Followup` from a background command are treated as failures (logged and edited
  with `config.strings.failed`).
- Functions are pure: `Ui.view(ctx, state)` and `Ui.update(ctx, state, input)`; `ctx` is the
  interaction's `Context` (`Context.from_interaction(interaction)`), passed by the generated
  dispatch (and background/runtime helpers). The current interaction is still available via
  `discord_http.context()` inside command methods (the generated App layer provides
  `discord_http.Session` around every call). `Ui` impl methods cannot call services or declare
  `fails` — Blood refuses `needs` on impl methods.

### Custom id and view identity

- View key = the originating interaction's snowflake id (unique; no random needed).
- `custom_id = "{view_key}:{event_code}"`; total <= 100 chars or `Violation.CustomIdTooLong`.
- Event code comes from `@derive(discord_http.Event)` on the user's closed `Event` enum (variant
  name; payload fields filled from interaction data on decode: select `values`; modal fields
  matched by input `custom_id` to variant field names). Unknown component types / raw escape:
  `discord_http.RawEvent { custom_id, component_type, values, resolved_json }` matchable in the
  user's Event enum.
- State is stored under the view key, tagged with the UI type in `ViewRecord.ui` (the full type
  path of the state type). On a component/modal interaction: parse the view key from
  `custom_id`, build the `EventInput` (`code` = the part after `:`), load the record, match
  `record.ui` to a UI type, decode `state_json` into that type, call
  `discord_http.ui_update(ctx, state, input)`, apply the returned `Update<S>` (render, diff, respond).

### Render loop, memo and diff

1. `view(ctx, state)` builds a `discord_http.View`; `view.memo(key, { => subview })` skips `subview` when
   the JSON-encoded key equals the cached key for that memo slot (key hash via
   `std.json.encode` + `std.hash.blake3`); cached components come from the view record.
2. `view.validate()` checks all Discord limits; violations are never sent.
3. Diff: store `last_render_hash = blake3(components_json)`. After rendering, if the new hash
   equals the stored one -> respond `DEFERRED_UPDATE_MESSAGE` (type 6), send no edit. Else respond
   `UPDATE_MESSAGE` (type 7) with the new components (plus flags).
4. Initial command reply: `CHANNEL_MESSAGE_WITH_SOURCE` (type 4) with `flags = IS_COMPONENTS_V2`
   (+ `EPHEMERAL` if the command/view is ephemeral).
5. Only `view` is memoized. Expensive I/O belongs in commands/`update`.

### Lifecycle, expiry and failures

- TTL: idle expiry (configurable, default 1 hour). On an expired click: send the configurable
  expired response (default ephemeral `discord_http.Strings.expired`, e.g. "This interaction
  expired.") and, as a safeguard, disable all interactive components on that message with the
  bot token (`PATCH /channels/{channel.id}/messages/{message.id}`), using the components in
  `interaction.message`; ephemeral messages cannot be edited by bot token after the 15-minute
  interaction token expires, so that safeguard applies to public messages.
- `Update.Deactivate`: re-render with every interactive component disabled, drop state.
- Handler failure (Blood `fails E`): ephemeral notice (default `discord_http.Strings.failed`),
  server-side log with details, always acknowledge Discord.
- Background command failure: the deferred reply (type 5) is already sent, so the worker edits
  the original response with `config.strings.failed` (and `"flags":64` when the command was
  ephemeral); an invalid view edits it with `config.strings.invalid_view`; a queue that is full or
  closed answers the initial request ephemeral `config.strings.failed`.
- View violates limits: ephemeral notice, log, never send the invalid payload.
- Missing or expired state: expired response + disable components as above.
- Invalid signature: HTTP 401 (required by Discord).
- Runtime traps (assert, bounds) still exit the Blood process with status 101 (Blood behavior);
  document to use checked operations in handlers.

### Command sync

- Implemented as `discord_http.sync(config, manifest_json, scope)` in `discord/sync.blood`: `PUT
  /applications/{application.id}/commands` (`Scope.Global`) or
  `PUT /applications/{application.id}/guilds/{guild.id}/commands` (`Scope.Guild { id }`) with
  the compile-time manifest JSON (all command types, because bulk overwrite replaces all types),
  headers `Authorization: Bot {bot_token}`, `User-Agent: {BOT_USER_AGENT}` and `Content-Type:
  application/json`. Returns `true` on 2xx, `false` on transport error, invalid header or
  non-2xx. Generated `{T}.sync(scope)` wraps
  `discord_http.sync(discord_http.config(), {T}.manifest(), scope)` (needs
  `discord_http.Settings`).
- Explicit `discord_http.sync(...)`; `discord_http.serve_with(port, ServeOptions { sync: Some(SyncOptions
  { ... }) })` runs it before serving (logging on failure and continuing); `discord_http.serve` and
  the default `ServeOptions` do no automatic sync.
- `discord_http.run(config, manifest_json, port) -> u8` and
  `discord_http.run_args(config, manifest_json, port, args) -> u8` are the CLI entry points: when
  the first argument is `sync`, a non-empty `DISCORD_GUILD_ID` selects `Scope.Guild { id }` and
  anything else `Scope.Global`, an empty `config.bot_token` prints
  `discord: DISCORD_BOT_TOKEN is required for sync` and returns `1`, and `sync` success/failure
  prints `discord: commands synced` / `discord: command sync failed` (return `0`/`1`). Without
  `sync`, it prints `discord: listening on 127.0.0.1:{port}` and serves; `std.sys.IoError` prints
  `discord: server failed: {kind}` and `http.RouteConflict` prints `discord: route conflict`, both
  returning `1`. `run` passes `std.os.args()` to `run_args`.
- Blood refuses `Copy` on `discord_http.Scope` because its `Guild { id: str }` field holds text
  (`invalid_copy`); `Scope` derives `std.Eq` and `std.Show` only.
- Example bot syncs a guild in dev (instant), global in production.

### Native adapter (`pkg/http`)

- `discord_http.serve(port)` (`discord/serve.blood`) serves `http.App` on `127.0.0.1:port` with
  `DEFAULT_BACKGROUND_WORKERS = 4` workers, `drain_ms = 5000`, no sync. `discord_http.serve_with(port,
  ServeOptions { addr, workers, drain_ms, sync })` adds explicit options: `addr` (default
  `http.LOOPBACK`), `workers` (default `DEFAULT_BACKGROUND_WORKERS`), `drain_ms` (default 5000),
  `sync` (`Option.None` default; `Some(SyncOptions { config, manifest_json, scope })` runs
  `discord_http.sync` first).
- `discord_http.Defaults` is a root-provide bundle of the layers a native bot needs:
  `{ std.Log.Null, Session.Jobs, Store.Memory, Rest.Http, Background.Memory, http.Client.Host }`.
- `serve` / `serve_with` open a `scope`, fork `workers` tasks running `Background.take()` ->
  `BackgroundHandler.run(job)` (exit on `BackgroundClosed`), `defer` `Background.close()` and join
  every worker, then call `http.serve_with(port, http.ServeOptions { addr, drain_ms }, |_|
  TickAction.Continue)`.
- `std.tasks.PoolTasks` is required in the root `provide` for native workers; each fork is a real
  OS thread task. Worker state must live in `Atomic`/`Mutex`/`Shared`.
- Generated `layer {T}.App: http.App` registers `POST {endpoint_path}`; verifies signature,
  handles PING, decodes the interaction, and answers `background: true` commands with type 5
  while submitting the raw body to `discord_http.Background` (see above).
- Raise `http.Config.max_body` for interaction payloads (default 1 MiB).
- `discord_http.Store.Memory` by default; app can provide another store layer.
- Optional `BodyPlan.Worker` offload for the interactions route so the reactor thread never runs
  handler code (requires `http.WorkerPool` + `WorkerLane.FromPool`, native only).

### Cloudflare Workers adapter (wasm32-unknown-unknown)

- Blood package `discord_http` compiles to wasm32-unknown-unknown (`--emit cdylib`).
- Export ABI (from `blood-workers-probe.md`):
  `@export("handle") pub fn handle(headers: [u8], body: [u8], mut out: [u8]) -> u32`
  (bytes written, or needed size), plus a background entry export.
- Host imports via `extern service` + `ffi.symbols` + `Link { ld_flags: ["--allow-undefined"] }`
  for host fetch/clock. Provided host Clock layer over `host_now_ns` (0.0.20
  `Clock.Live.now/wall` return 0 on wasm).
- JS glue (`examples/counter_workers/workers/index.js`):
  - `fetch(request)`: read raw body bytes; call `handle(headers_bytes, body_bytes, preloaded_bytes, out)`; return
    the Response it produced.
  - State store calls (KV or Durable Object) are async in Workers, so the JS glue performs them
    around the synchronous wasm calls: parse/plan call -> await store load -> handle with state
    -> await store save.
  - For `background: true`: return the deferred response, then `ctx.waitUntil(...)` invokes the
    second wasm export and performs the outbound `fetch` (PATCH @original) since Blood wasm
    cannot await fetch.
  - Workers CPU limits: Free 10 ms/request, Paid 30 s default (5 min max); `waitUntil` up to
    30 s.
- Settled adapter shape (`examples/counter_workers`):
  - Library seam `discord_http.HostCalls` (`discord/host.blood`): `now_ns`, `store_put`,
    `store_delete`, `rest_request`, `rest_request_auth`, `rest_request_files`, `background_submit`.
    Library layers `discord_http.HostClock`, `discord_http.Store.Host(move preloaded: Option<str>)`,
    `discord_http.Rest.Host` and `discord_http.Background.Host` depend on it. The example declares
    `shareable extern service Host` with the seven wasm imports and implements the seam with
    `HostBridge`.
  - `rest_request_auth(method, url, authorization, body)` lets `Rest.Host.edit_message`/
    `delete_message` send `Authorization: Bot <token>`; `rest_request_files(method, url,
    authorization, payload_json, filename, content_type, data)` carries one file (the host seam's
    `files[0]` limit; native `Rest.Http` handles any count). `workers/glue.js` builds a `FormData`
    with `payload_json` and a `files[0]` `Blob` (filename + content type from the import), adds
    the `Authorization` header when non-empty, and sends it with `fetch()`; JSON requests still
    send `content-type: application/json`.
  - Exports: `handle(headers, body, preloaded, mut out) -> u32` and
    `handle_background(interaction_json, mut out) -> u32`; out-buffer envelope = `u16 LE status`
    + 2 reserved zero bytes + body bytes; return bytes written or needed size (two-call).
  - `Store.Host.get` returns the preloaded KV value for the request's view key (checking the
    record's `expires_at_ns`); `put`/`delete` queue `host_store_put`/`host_store_delete`.
  - View key computed in JS: `interaction.id` (type 2), `custom_id` prefix before `:` (types 3
    and 5), none (types 1 and 4).
- Registration/sync on Workers: JS glue or native CLI performs the outbound REST call with
  `fetch`; Blood core provides the manifest JSON.

## Example bot (`examples/counter`)

- Four independent UI types, each a state struct with its own event enum and `impl discord_http.Ui`
  (all `Ui` methods receive the interaction `Context` as `ctx`):
  - `CounterState` (`CounterEvent`): `/counter start:n` renders `Count: n (step 1)` with `+1`,
    `-1`, `Reset`, `Rename` buttons and a `Step` select (1/5/10); `Rename` opens a modal whose submit
    updates the title.
  - `PollState` (`PollEvent`): `/poll question` renders the question with `Yes`/`No` buttons and
    vote counts, `Viewing as: <ctx.username>` and `Last voter: <ctx.user_id recorded on vote>`.
  - `WeatherState` (`WeatherEvent`): `/weather city` with autocomplete (`city`) shows the city
    and a `Details` toggle.
  - `SlowState` (`SlowEvent`): `/slow url` with `background: true` — deferred response, worker
    renders the view and edits the original; a `Toggle` button flips the status.
- Commands return the UI state type; each record's `ui` tag routes component/modal clicks back to
  the owning UI type.
- `main()` reads `Config.from_env()`, provides
  `discord_http.Settings = discord_http.Settings.Fixed(config)` with `discord_http.Defaults`,
  `CounterLive`, `CounterUi.App` and `CounterUi.Background`, and calls `CounterUi.run(port)`.
- Uses `discord_http.testkit` for end-to-end tests of command dispatch, routing and view
  validation.

## Tests and proof of limits

- `discord_http.View.validate()` is the single implementation of Discord's limits, used by the
  runtime before every send and by tests.
- Library helpers per UI type: `discord_http.ui_view(ctx, state)` and
  `discord_http.ui_view(ctx, state).validate(view_key)`.
- `discord_http.testkit`: build signed interaction payloads (slash, component, modal submit,
  autocomplete, context menu) with a test key; dispatch through the real `App` layer via
  `http.call` / `TestReq` without a socket; helpers to read the JSON response and assert the
  reply type and components.
- Tests can loop over states or use `pkg/verify` property tests: for every generated state,
  `discord_http.ui_view(ctx, state).validate("").is_empty()`.
- Runtime guarantee: no invalid view is ever sent (validation failure -> ephemeral error + log).
- Verification commands: `blood check`, `blood test`, `blood lint`, plus the wasm build.
- Test suites cover multipart boundary/body bytes (`discord/multipart_tests.blood`), `Reply`
  attachments and multipart responses (`discord/reply_tests.blood`), `Rest.Http` multipart and
  bot-token edit/delete (`discord/rest_tests.blood`), `HostCalls`/`Rest.Host` queueing
  (`discord/host_tests.blood`), manifest `integration_types`/`contexts`
  (`discord/commands_tests.blood`), the `Update.Followup` file path (`discord/runtime_tests.blood`)
  and the Workers glue harness (`node examples/counter_workers/workers/test.mjs`).

## Evidence files

- `/home/kyza/.hermes/profiles/coder/cache/scratch/discord-research/libs-survey.md`
- `/home/kyza/.hermes/profiles/coder/cache/scratch/discord-research/blood-derive-probe.md`
- `/home/kyza/.hermes/profiles/coder/cache/scratch/discord-research/blood-workers-probe.md`
- `/home/kyza/.hermes/profiles/coder/cache/scratch/discord-research/blood-bg-probe.md`
- `/home/kyza/.hermes/profiles/coder/cache/scratch/discord-research/blood-view-probe.md`
- `/home/kyza/.hermes/profiles/coder/cache/scratch/discord-research/blood-ambient-probe.md`
- Raw Discord docs clone: `/home/kyza/.hermes/profiles/coder/cache/scratch/discord-docs/discord-api-docs`
- Raw Blood source clone: `/home/kyza/.hermes/profiles/coder/cache/scratch/blood-repo`
