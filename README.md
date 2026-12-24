# blood-discord-http

**Reactive Discord bots for Blood, served over Discord HTTP Interactions (no gateway).**

## What is this?

`blood-discord-http` is a Blood package named `discord_http` for building Discord bots without a
gateway. Discord sends every slash command, button click, select menu, modal submit and
autocomplete request as an HTTPS `POST` to one Interactions Endpoint URL. The library verifies the
Ed25519 signature, decodes the interaction and answers with a Components V2 message.

A bot is a set of **UI types**, one per kind of message. Each UI type is a state value with a
`discord_http.Ui` implementation: `view(ctx, state)` builds the message and
`update(ctx, state, input)` returns the next effect, where `ctx` is the interaction's
`discord_http.Context` (user, interaction id, guild, channel, message, locale). Commands return
a UI type, and every stored view records which UI type its state belongs to, so each button
click or modal submit is routed back to the UI that created it.

**Package:** `discord_http` · **Namespace:** `discord_http` (`discord_http.View`, `discord_http.Commands`, ...) · **Design:** [DESIGN.md](DESIGN.md)

## Why it is different

- **No gateway.** HTTP interactions only: one HTTPS endpoint, no gateway connection or intents.
- **One UI per message.** Every UI type is its own state type implementing `discord_http.Ui`; commands return UI types and the library generates the tag/union dispatch (`ViewRecord.ui`).
- **Reactive UI loop with typed events.** `view(ctx, state)` renders; `update(ctx, state, discord_http.EventInput)` returns `Update<S>` after `MyEvent.decode(input.code, input)`. `ctx` is the interaction's `Context`, built from the interaction itself (so a click sees the clicker, not the command invoker).
- **Derive the whole bot.** `@derive(discord_http.Commands)` generates the manifest, typed option decoding, per-UI dispatch and the `App`/`Background` layers; `@derive(discord_http.Event)` generates `code` and `decode`.
- **Config from env or a file.** `Config.from_env`, `Config.from_toml` (default), `Config.from_json` and `Config.from_file`, plus the ambient `discord_http.Settings` service (`Settings.Fixed`/`.Env`/`.Toml`/`.Json`/`.File`) read through `discord_http.config()`.
- **Components V2, built in.** A fluent builder covers every message and modal component type.
- **Limits checked before sending.** 40 components, 4000 characters of text and the rest of Discord's limits are validated before every send.
- **Diff before edit.** An unchanged render answers type 6 `DEFERRED_UPDATE_MESSAGE` (a no-op acknowledgement) instead of editing the message.
- **Memoized subtrees via `View.memo`.** `view.memo(key, build)` marks reusable subtrees; the runtime owns the memo cache (see [the reference](docs/REFERENCE.md#viewmemo)).
- **Ambient `discord_http.context()`.** Read the current interaction anywhere in a command method, with a separate context per job; `Ui.view` / `Ui.update` receive the same `Context` as `ctx`.
- **Per-view `Store` with TTL.** State is stored per view key with a one-hour default TTL, in memory or Workers KV.
- **Native and Workers adapters.** Serve with `pkg/http` (`discord_http.serve`) or deploy to Cloudflare Workers.
- **Background commands.** Long-running commands defer with type 5 and finish on worker threads.
- **File attachments.** Upload images and files with `FileUpload`; multipart/form-data is encoded for inline replies, edits and followups.
- **Bot-token edits after the interaction expires.** `Rest.edit_message` / `delete_message` update or remove a message without the interaction token.
- **Command sync.** Register commands globally or per guild with `{T}.sync` / `discord_http.sync`; optional `integration_types`/`contexts` per command for user-install apps.
- **Testkit included.** `discord_http.testkit` builds signed requests and interaction payloads for tests.

## Install

Add these two deps to `package.blood` (inside `deps: [...]`):

```blood
Dep {
    name: "discord_http"
    source: .Git {
        url: "https://github.com/Kyza/blood-discord-http.git"
        rev: "<commit hash>"
        path: "discord"
    }
    caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]
}
Dep { name: "http", source: .Blood, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
```

**Replace `<commit hash>` with a 40-hex commit SHA from
https://github.com/Kyza/blood-discord-http/commits/trunk, then run `blood pkg lock`** to pin it in
`package.lock` (the lock also pins the library's transitive `toml` dependency). `path: "discord"`
picks the library package inside the repository. `.Env` and `.Stdio` on `discord_http` are needed
by `Config.from_env` and `discord_http.run`. Requires Blood 0.0.22 or newer.

Blood can also add the dependency and print the matching grant lines for you:

```sh
blood pkg add github:Kyza/blood-discord-http@<commit hash> --path discord --name discord_http \
  --caps Clock,Env,Fs,Net,Process,Random,Scheduler,Stdio
```

Create `workspace.blood` beside `package.blood`. These 3 grants are for an app with both
`discord_http` and `http` as direct dependencies:

```blood
Workspace {
    members: ["."]
    grants: [
        Grant { via: ["http", "schedule"], caps: [.Clock] }
        Grant { via: ["http", "tls"], caps: [.Fs] }
        Grant { via: ["http", "tls.io"], caps: [.Fs, .Net] }
    ]
}
```

If your app depends **only** on `discord_http` (no direct `http` dep), use the 4 grants that
`blood pkg add` prints instead; the full block and grant rules are in
[docs/REFERENCE.md#install-and-grants](docs/REFERENCE.md#install-and-grants).

**Names:** the package is `discord_http` and the code namespace is `discord_http`
(`discord_http.View`, `discord_http.Commands`, ...). `--name discord_http` matches the package's
own name; package aliases are not supported.

## Example

A minimal bot: one `/counter` command returning a `Counter` UI type, one `+1` button, and the
`Ui` implementation. Add as many UI types as you like; each one has its own state struct, event
enum and `Ui` impl.

```blood
namespace my_bot

@derive(std.Json, std.Eq, std.Show)
pub struct Counter {
    pub count: i64 = 0,
}

@derive(discord_http.Event, std.Json, std.Eq, std.Show)
pub enum CounterEvent {
    Inc,
}

impl discord_http.Ui for Counter {
    fn view(ctx: discord_http.Context, state: Counter) -> discord_http.View {
        discord_http.view()
            .text("Count for ${ctx.username}: ${state.count}")
            .row([discord_http.button("+1", CounterEvent.Inc)])
    }

    fn update(ctx: discord_http.Context, state: Counter, input: discord_http.EventInput) -> discord_http.Update<Counter> {
        let _ = ctx
        match CounterEvent.decode(input.code, input) {
            .Some(.Inc) => discord_http.Update.Render { state: Counter { count: state.count + 1i64 } },
            .None => discord_http.Update.Render { state: state.clone() },
        }
    }
}

@derive(discord_http.Commands)
pub service BotUi {
    @discord_http.command(description: "Start a counter")
    fn counter(@discord_http.option.Option(description: "Starting count") start: i64) -> Counter
}

pub layer BotLive: BotUi {
    fn counter(start: i64) -> Counter {
        Counter { count: start }
    }
}

pub fn main() -> u8 needs { std.sys.Host } {
    let config: discord_http.Config = try {
        discord_http.Config.from_env()?
    } catch {
        err => {
            std.sys.Stdio.eprintln("my_bot: ${err.describe()}")
            return 1u8
        },
    }
    provide {
        discord_http.Defaults,
        discord_http.Settings = discord_http.Settings.Fixed(config),
        BotLive,
        BotUi.App,
        BotUi.Background,
    } {
        BotUi.run(8080u16)
    }
}
```

### Configuration file

Instead of the environment, `discord_http.Settings` can read a config file with
`Settings.File(path)`: TOML by default, JSON when the path ends with `.json`.

```toml
public_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
application_id = "123456789012345678"
bot_token = "your-bot-token"
endpoint_path = "/"
view_ttl_ns = 3600000000000

[strings]
expired = "This interaction expired."
failed = "Something went wrong."
unknown_command = "Unknown command."
invalid_view = "This view could not be rendered."
```

```blood
provide {
    discord_http.Defaults,
    discord_http.Settings = discord_http.Settings.File("bot.toml"),
    BotLive,
    BotUi.App,
    BotUi.Background,
} {
    BotUi.run(8080u16)
}
```

`public_key` (64 hex characters) and `application_id` (non-empty string) are required; the other
keys are optional. Unknown keys are ignored. `Settings.File` reads the file once at provide time
and fails with `ConfigError`, `std.sys.IoError` or `std.Malformed` if it cannot, so the enclosing
`provide` must sit in a function that handles those errors (`try { provide { ... } { ... } } catch
{ ... }`); the other layers are `Settings.Fixed(config)`, `Settings.Env` (the environment
variables below), `Settings.Toml(text)` and `Settings.Json(text)`.

### Running it

```sh
export DISCORD_PUBLIC_KEY=...        # 64 hex chars, from the Discord Developer Portal
export DISCORD_APPLICATION_ID=...
export DISCORD_BOT_TOKEN=...

blood run my_bot.main -- sync   # register commands (global; Scope.Guild is instant while developing)
blood run my_bot.main           # run the server on 127.0.0.1:8080
cloudflared tunnel --url http://localhost:8080   # expose the local server to Discord over HTTPS
```

Set the **Interactions Endpoint URL** in the Discord Developer Portal (General Information) to the
printed `https://<something>.trycloudflare.com/` URL (the trailing `/` matches the default
`Config.endpoint_path`). Discord immediately sends a signed PING (`{"type":1}`) and the bot answers
`{"type":1}`. The `sync` argument runs `discord_http.sync(config, {T}.manifest(), scope)` through
`BotUi.run(port)` (global, or `Scope.Guild { id }` when `DISCORD_GUILD_ID` is set and non-empty).
There is no gateway intent to configure. (`examples/counter` adds optional `DISCORD_GUILD_ID` and
`PORT`.)

## Cloudflare Workers

Deploy the same bot to Cloudflare Workers: `examples/counter_workers` exports the interaction handler from a Blood `wasm32-unknown-unknown` package, with JS glue providing the host imports and draining queued effects, `wrangler.toml`, a sync script and a Node harness. Details and the ABI are in [docs/REFERENCE.md#cloudflare-workers](docs/REFERENCE.md#cloudflare-workers) and [examples/counter_workers/README.md](examples/counter_workers/README.md).

## Testing

`discord_http.testkit` is part of the library and safe to use from consumer tests: it builds signed request headers and slash/component/modal/autocomplete interaction bodies, plus a test `Config` with a known seed. See [docs/REFERENCE.md#testing-with-the-testkit](docs/REFERENCE.md#testing-with-the-testkit) for the API, typical wiring and test notes.

## Documentation

- [docs/REFERENCE.md](docs/REFERENCE.md) — full reference: install and grants, per-UI reactive model, derive surface, config and Settings, runtime pieces, serve/sync, Cloudflare Workers, Components V2, modals, limits, testkit, example bot walkthrough and library layout.
- [DESIGN.md](DESIGN.md) — design decisions and Discord/Blood contract notes.
- [examples/counter](examples/counter) — native example bot: independent Counter, Poll, Weather and Slow UI types, modal, select, autocomplete, background command.
- [examples/counter_workers](examples/counter_workers) — Cloudflare Workers wasm adapter, JS glue and wrangler config.

## Developing this repository

```sh
blood check
blood test
blood lint discord
cd examples/counter && blood build -o ../../.scratch/counter_bot
cd examples/counter_workers && \
  BLOOD_WASM_LD=/home/kyza/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/gcc-ld/wasm-ld \
  blood build counter_workers.main --target wasm32-unknown-unknown --emit cdylib -o counter_workers.wasm
```

`blood check` and `blood test` cover every workspace member (`discord` and `examples/*`). The full gate list (including example lint and the Workers Node harness) is in [docs/REFERENCE.md#developing-this-repository](docs/REFERENCE.md#developing-this-repository).
