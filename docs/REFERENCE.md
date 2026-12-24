# discord_http reference

Full reference for the `discord_http` Blood package (repository `blood-discord-http`). The short
product overview and the minimal bot live in [README.md](../README.md).

## Contents

- [Install and grants](#install-and-grants)
- [Minimal bot and responses](#minimal-bot-and-responses)
- [Lock, check and test](#lock-check-and-test)
- [Run, register and expose](#run-register-and-expose)
- [The reactive model](#the-reactive-model)
- [Derive surface reference](#derive-surface-reference)
- [Runtime pieces](#runtime-pieces)
- [Native serve and sync](#native-serve-and-sync)
- [Cloudflare Workers](#cloudflare-workers)
- [Components V2](#components-v2)
- [Testing with the testkit](#testing-with-the-testkit)
- [The example bot](#the-example-bot)
- [Developing this repository](#developing-this-repository)
- [Library layout](#library-layout)

## Install and grants

### Add the dependency

Create `package.blood`:

```blood
Package {
    name: "my_bot"
    entry: "my_bot.main"
    deps: [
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
    ]
}
```

**Replace `<commit hash>` with a 40-hex commit SHA from
https://github.com/Kyza/blood-discord-http/commits/trunk so the dependency is locked to that
commit, then run `blood pkg lock` to pin it in `package.lock`.** `path: "discord"` picks the
library package inside the repository. The `.Env` and `.Stdio` capabilities on `discord_http` are
needed by `Config.from_env` and `discord_http.run`; a remote package's `Dep { caps: [...] }` is the
capability ceiling, so omitting them gives
`[check] rejected service_wiring: \`discord_http.Config.from_env\` needs \`std.sys.Env\` (\`.Env\`), which its external package was not granted`.

Blood can also add the dependency and print the matching grant lines for you:

```sh
blood pkg add github:Kyza/blood-discord-http@<commit hash> --path discord --name discord_http
```

`--name discord_http` matches the package's own name; package aliases are not supported.

### Add the workspace grants

Create `workspace.blood` beside `package.blood`:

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

These 3 grants are for a consumer with **both** `discord_http` and `http` as direct dependencies
(the manifest above). The `caps` on `discord_http` must cover what the library passes on to its
own `http` dependency; a workspace dependency's `caps` and the dependency's `Dep.caps` must both
cover it.

If your app depends **only** on `discord_http` (no direct `http` dep), `http` is transitive and
you need the 4 grants `blood pkg add` prints:

```blood
Workspace {
    members: ["."]
    grants: [
        Grant { via: ["discord_http", "http"], caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
        Grant { via: ["discord_http", "http", "schedule"], caps: [.Clock] }
        Grant { via: ["discord_http", "http", "tls"], caps: [.Fs] }
        Grant { via: ["discord_http", "http", "tls.io"], caps: [.Fs, .Net] }
    ]
}
```

Do not add a `via: ["discord_http", "http"]` grant when `http` is also a direct dependency: a
direct dependency's authority stays on its `Dep` edge, not a grant.

## Minimal bot and responses

The complete minimal bot (also shown in [README.md](../README.md#example)).

Create `main.blood`:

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

What Discord sends and the `App` layer answers:

| Request | Response |
|---|---|
| Valid signature, body `{"type":1}` (PING) | `200 application/json`, `{"type":1}` |
| Missing/invalid `X-Signature-Ed25519` or `X-Signature-Timestamp` | `401`, text `invalid request signature` |
| Signed but malformed Interaction JSON | `400`, text `malformed interaction JSON` |
| Signed but unknown interaction type (not 1-5) | `400`, text `unknown interaction type` |
| Non-`POST` or unmatched path | `http.unmatched_response` (404/405) |

Signatures are Ed25519 over `timestamp ++ raw_body` with the application public key, checked
by `discord_http.PublicKey.verify`. `Config.from_hex` parses a 64-character hex key.

## Lock, check and test

```sh
blood pkg lock
blood check
blood test
```

`blood pkg lock` resolves the Git commit and writes `package.lock` (commit it with your bot).
`blood check` type-checks every package and `blood test` runs every `test` block. A quick test
that the dependency resolves:

```blood
test "reply pong" {
    assert discord_http.Reply.pong().to_json() == "{\"type\":1}"
}
```

## Run, register and expose

### Run the bot

```sh
export DISCORD_PUBLIC_KEY=...   # 64 hex characters, from the Discord Developer Portal
blood run my_bot.main
# serves on 127.0.0.1:8080
```

Or build a binary once and run it:

```sh
blood build -o ./my_bot
./my_bot
```

`discord_http.serve(8080u16)` listens on `127.0.0.1:8080`.

### Register the commands

Discord only offers commands that have been registered. With `DISCORD_APPLICATION_ID` and
`DISCORD_BOT_TOKEN` set, the minimal bot above registers them when run with `sync`:

```sh
export DISCORD_APPLICATION_ID=...
export DISCORD_BOT_TOKEN=...
blood run my_bot.main -- sync
# my_bot: commands synced
```

`BotUi.sync(discord_http.Scope.Global)` (which reads the ambient `discord_http.config()` from the
provided `Settings`) bulk-overwrites your global commands. For
instant registration while developing, use `discord_http.Scope.Guild { id: "<guild id>" }`
instead; global commands can take a while to appear.

### Expose the endpoint to Discord

Discord needs a public HTTPS URL. Tunnel your local server:

```sh
cloudflared tunnel --url http://localhost:8080
# copy the printed https://<something>.trycloudflare.com URL
```

In the Discord Developer Portal, open your application, go to **General Information** and set
**Interactions Endpoint URL** to `https://<tunnel-host>/` (the trailing `/` matches the default
`Config.endpoint_path`). Discord immediately sends a signed PING (`{"type":1}`); the bot answers
`{"type":1}` with `Content-Type: application/json` and Discord accepts the URL.

There is no gateway intent to configure: the Interactions Endpoint URL and command registration
are all Discord needs.

## The reactive model

A bot is one service deriving `discord_http.Commands` plus one UI type per kind of message. Each
UI type is:

1. **State** `S`: a named type implementing `std.Json` (usually `@derive(std.Json, ...)`) and
   `discord_http.Ui`.
2. **Event** `E`: a non-linear `enum` deriving `discord_http.Event` (or a hand-written impl).
   The derive generates `code(a: Self) -> str` (the variant name, payload variants included) and
   `decode(code: str, input: discord_http.EventInput) -> Option<Self>` (fills `str`, `i64`,
   `bool` and `Vec<str>` fields from the `EventInput`; an unknown code reaches a variant holding a
   single `discord_http.RawEvent` field, or `None`).
3. **`impl discord_http.Ui for S`** with:
   - `fn view(ctx: discord_http.Context, state: S) -> discord_http.View` — renders a Components V2 view;
   - `fn update(ctx: discord_http.Context, state: S, input: discord_http.EventInput) -> discord_http.Update<S>` — decodes the
     event (typically `MyEvent.decode(input.code, input)`) and returns the next effect.

`ctx` is the interaction's `discord_http.Context`: on a command it is the invoking user's context, on a component or modal interaction it is the clicking/submitting user's context, and in a background command it is the queued interaction's context. `input` is the `discord_http.EventInput` (`custom_id`, `code`, `component_type`, `values`, `resolved_json`, modal `fields`).

Command methods return either a UI type `S` (the initial state) or `discord_http.Update<S>`. The
service may declare any number of UI types across its commands: two commands may return the same
UI type, and each command's UI type gets a stable tag (the type's full path, e.g.
`my_bot.Counter`) stored in `ViewRecord.ui`.

```blood
pub trait Ui {
    fn view(ctx: discord_http.Context, state: Self) -> discord_http.View
    fn update(ctx: discord_http.Context, state: Self, input: discord_http.EventInput) -> discord_http.Update<Self>
}

pub fn ui_view<S: Ui>(ctx: discord_http.Context, state: S) -> discord_http.View
pub fn ui_update<S: Ui>(ctx: discord_http.Context, state: S, input: discord_http.EventInput) -> discord_http.Update<S>
```

`Ui` implementations are pure: impl methods cannot declare `needs`, so they cannot call services
(no `discord_http.context()`, no `discord_http.config()`). The interaction data is passed in as
`ctx`; read the interaction in the command method before building the state if the initial state
depends on it, or put capability-bearing work in the command method.

### View identity and `custom_id`

- **View key** = the originating interaction's snowflake `id`.
- Every event-bound component's `custom_id` is `"{view_key}:{event_code}"` (max 100 characters;
  violation `CustomIdTooLong`). Field-named modal inputs use the field name as the event code,
  e.g. `"{view_key}:title"`.
- On a command interaction the command runs, its UI type's tag is stored in `ViewRecord.ui`
  alongside `state_json`, the view is rendered with `discord_http.ui_view(ctx, state)` (where
  `ctx = discord_http.Context.from_interaction(interaction)`), validated and
  answered type 4 (or the `Update` effect).
- On a component or modal interaction, the runtime builds the `EventInput` (`custom_id`, `code`,
  `component_type`, `values`, `resolved_json`, modal `fields`), loads the stored `ViewRecord` for
  the view key (the part of `custom_id` before its first `:`), matches `record.ui` to a UI type,
  decodes `record.state_json` into that concrete type, calls
  `discord_http.ui_update(ctx, state, input)` and applies the returned `discord_http.Update<S>`.
- A missing or expired record answers ephemeral `config.strings.expired`. A record whose `ui` tag
  matches no UI type of the service answers ephemeral `config.strings.unknown_command`; a record
  whose `state_json` does not decode into its UI type answers ephemeral `config.strings.failed`.
- Unknown component types and unknown event codes can be captured by a `discord_http.RawEvent`
  variant: `Raw { event: discord_http.RawEvent }` with `{ custom_id, component_type, values,
  resolved_json }`. When `decode` answers `None` the UI's `update` decides what to do (for example
  answer `Update.Reply` with `Reply.ephemeral("Unknown command.")`).

### `discord_http.Update<S>` effects

| Effect | Response and behavior |
|---|---|
| `Render { state }` | From a command: type 4 `CHANNEL_MESSAGE_WITH_SOURCE` carrying the Components V2 view (`flags` includes `IS_COMPONENTS_V2 = 32768`, plus `EPHEMERAL = 64` when the command is ephemeral or the view is ephemeral). From a component/modal interaction: re-renders from `state`; if the rendered components JSON changed, type 7 `UPDATE_MESSAGE` with the new components; if unchanged, type 6 `DEFERRED_UPDATE_MESSAGE` (no-op acknowledgement, no message edit). State is saved either way. |
| `OpenModal { state, modal }` | Validates the modal, saves state, answers type 9 `MODAL` with `custom_id = "{view_key}:{event_code}"`, title and Components V2 modal components. Invalid modal -> ephemeral `config.strings.invalid_view`. |
| `Reply { state, reply }` | Saves state and answers with the given `discord_http.Reply` (for example `discord_http.Reply.text("...")` or `discord_http.Reply.ephemeral("...")`, type 4). |
| `Followup { state, reply }` | Saves state, POSTs the reply's message payload to the interaction webhook through `discord_http.Rest.followup`, then answers type 6 for a component/modal interaction or type 5 for a command. A failed REST send answers ephemeral `config.strings.failed`. |
| `Deactivate { state }` | Re-renders with every interactive component disabled, deletes the stored record, and answers type 7 (or type 6 when the disabled rendering is unchanged, or type 4 for a command). Later clicks on that view answer ephemeral `config.strings.expired`. |

Convenience constructors exist too: `discord_http.Update.render(state)`, `.open_modal(state,
modal)`, `.reply(state, reply)`, `.followup(state, reply)`, `.deactivate(state)`.

### Diff and no-op responses

`apply_render` compares the new `View.components_json(view_key)` string with the record's
stored `rendered_json`:

- different -> type 7 `UPDATE_MESSAGE` with the new components;
- identical -> type 6 `DEFERRED_UPDATE_MESSAGE` (`{"type":6}`).

Both paths save the new state and refresh the record. Component/modal interactions that
produce an unchanged view therefore cost no message edit.

### `View.memo`

`view.memo<K>(key: K, build: () -> Vec<Component>)` is available as a builder combinator: it
calls `build()` and appends the returned components. Closures are second-class in Blood, so
`build` must be a closure literal. **The current runtime does not cache memo results**:
`View.memo` always evaluates (`/// shortcut: the runtime owns the memo cache; this builder
combinator always evaluates.`), `ViewRecord.memo_json` exists but the runtime never populates
it (new records start with `memo_json: ""`), and `apply_render` compares rendered components.
Expensive I/O belongs in commands or `update`, not in `view`.

### Sessions and `discord_http.context()`

The generated `App` layer enters a `discord_http.Context` into `discord_http.Session` around each
dispatch and leaves it afterwards. Handlers read the current interaction with
`discord_http.context()` (needs `discord_http.Session`); `Ui.view` / `Ui.update` receive the same
context as their `ctx` first argument. `Session.Jobs` keys contexts by
`std.tasks.job_id()`, so concurrent `PoolTasks` workers each see their own interaction.
`Session.Live(ctx)` holds one fixed context instead.

## Derive surface reference

### `@derive(discord_http.Commands)` on a `service`

Every operation must carry exactly one Discord marker attribute.

| Attribute | Where | Keys / shape |
|---|---|---|
| `@discord_http.command(description: "...", name: "...", group: "...", background: true, ephemeral: true, integration_types: "1", contexts: "0,1,2")` | slash command method | `description` required (1-100 chars); `name` defaults to the method name (lowercase, 1-32 chars, Discord's slash-name rule); `group` puts the command as a type 1 subcommand of top-level command `group` (one group level; the group's top-level description is the group name); `background` and `ephemeral` are boolean flags. `integration_types` and `contexts` are optional comma-separated integers emitted as manifest arrays (see [Manifest JSON](#manifest-json)). Returns the UI state type `S` or `discord_http.Update<S>`. |
| `@discord_http.autocomplete` | `fn city(query: str) -> Vec<discord_http.Choice>` | Zero or more per service, one `query: str` parameter. Linked from a command option by `autocomplete: "city"`. May declare `fails`. |
| `@discord_http.user_command` | `fn inspect(target: discord_http.User) -> S` or `-> discord_http.Update<S>` | User context-menu command (manifest type 2). Optional `name:`/`description:`/`integration_types:`/`contexts:` on the attribute; manifest emits `{"name":..., "type":2}` plus the optional scope arrays. |
| `@discord_http.message_command` | `fn quote(target: discord_http.Message) -> S` or `-> discord_http.Update<S>` | Message context-menu command (manifest type 3). Optional `name:`/`description:`/`integration_types:`/`contexts:`; manifest emits `{"name":..., "type":3}` plus the optional scope arrays. |
| `@discord_http.option.Option(description: "...", min: N, max: N, min_length: N, max_length: N, autocomplete: "city")` | command parameter | Parameter metadata; see below. |

There are no `@discord_http.render` / `@discord_http.update` methods: each UI state type implements
the `discord_http.Ui` trait (`view(ctx, state)` and `update(ctx, state, input)`) instead. Command methods and autocomplete methods
may declare `fails`; failures are caught and answered with ephemeral `config.strings.failed` and
logged. `Ui.view` / `Ui.update` are pure trait impls, so they cannot declare `needs` or `fails`;
they receive the interaction as `ctx` instead of calling `discord_http.context()`.
`Event.decode` answers `None` for an unknown event code unless the event enum has a single-field
`discord_http.RawEvent` variant, which captures the raw payload instead.

### Why `@discord_http.option.Option(...)` and not `@Option(...)`

Blood only reads parameter attributes whose trait is the deriving trait or its `attr_owner`. A
trait named `Option` in `namespace discord_http` would shadow the prelude `Option<T>` type for the
whole package, so the parameter attribute owner lives in `discord_http.option`. The spelling is
exactly:

```blood
@discord_http.option.Option(description: "City", autocomplete: "city") city: str
```

A bare `@Option(description: ...)` resolves to the prelude `Option` type and is silently
ignored by the compiler; the deriver then refuses the parameter because `description` is
missing. `autocomplete` is the **string name** of a `@discord_http.autocomplete` method on the same
service because Blood cannot resolve a service operation as a function-valued attribute.

Parameter attribute keys:

- `description`: required, 1-100 characters.
- `min`, `max`: INTEGER/NUMBER (`i64`/`f64`) only; `min <= max`.
- `min_length`, `max_length`: STRING (and enum choice) only; `0..=6000` and `1..=6000`;
  `min_length <= max_length`.
- `autocomplete`: STRING, INTEGER or NUMBER only; names an `@discord_http.autocomplete` method;
  cannot be combined with enum choices.

Required options must be declared before optional (`Option<T>`) ones.

### Option type mapping

| Blood parameter type | Discord option type | Notes |
|---|---|---|
| `str` | `STRING` (3) | |
| `i64` | `INTEGER` (4) | supports `min`/`max` |
| `f64` | `NUMBER` (10) | supports `min`/`max` |
| `bool` | `BOOLEAN` (5) | |
| `discord_http.User` | `USER` (6) | |
| `discord_http.Channel` | `CHANNEL` (7) | |
| `discord_http.Role` | `ROLE` (8) | |
| `discord_http.Mentionable` | `MENTIONABLE` (9) | |
| `discord_http.Attachment` | `ATTACHMENT` (11) | |
| fieldless non-linear `enum` | `STRING` (3) with `choices` | choice `name` and `value` are both the variant name (max 25) |
| `Option<T>` | optional version of `T` | `required` is omitted (Discord default false); omitted option decodes as `Option.None` |

The deriver refuses unsupported option types, linear enums, payload enum variants, empty
enums, invalid names/descriptions, duplicate option names, required options after optional
ones, more than 25 options, more than 25 choices, invalid `min`/`max`/`min_length`/`max_length`
combinations, autocomplete linked to a missing method, and an autocomplete combined with enum
choices. It also refuses a service with no command method, and a command whose return type is not
a named UI type `S` or `discord_http.Update<S>` (for example `-> str` or
`-> discord_http.Update<str>`).

### Manifest JSON

`{T}.manifest()` returns the JSON array for Discord's bulk overwrite:

- slash commands: `{"name","type":1,"description","options":[...]}` where each option has
  `type`, `name`, `description`, plus `required: true`, `choices`, `min_value`, `max_value`,
  `min_length`, `max_length`, `autocomplete: true` as applicable;
- user commands: `{"name":..., "type":2}`;
- message commands: `{"name":..., "type":3}`.

Subcommand groups appear as one top-level command named after the group with `type:1` and the
group's subcommands in `options`. Commands are emitted in declaration order. Bulk overwrite
replaces every command type, so the manifest always contains all of them.

Optional scope fields on every command object:

- `"integration_types":[...]` from `integration_types: "1"` (comma-separated integers; each value
  `0` = `GUILD_INSTALL` or `1` = `USER_INSTALL`);
- `"contexts":[...]` from `contexts: "0,1,2"` (comma-separated integers; each value `0` = `GUILD`,
  `1` = `BOT_DM`, `2` = `PRIVATE_CHANNEL`).

Both fields are emitted only when the attribute is present, in attribute order after `options`.
Values are validated at compile time: non-integers, empty tokens and out-of-range values are
`std.meta.Refused` derive errors. For a user-install-only app use `integration_types: "1",
contexts: "0,1,2"`:

```blood
@discord_http.command(description: "Compute", integration_types: "1", contexts: "0,1,2")
fn compute(expr: str) -> Answer
```

On a grouped slash command the attributes apply to the top-level group object (taken from the
group's first subcommand), because Discord defines `integration_types`/`contexts` only at the top
level.

### Generated items in the `{T}` namespace

- `{T}.manifest() -> str` — the JSON array of application commands.
- `{T}.is_background_command(interaction) -> bool`.
- `{T}.background_ephemeral(interaction) -> bool`.
- `{T}.dispatch_autocomplete(interaction: discord_http.Interaction) -> discord_http.AutocompleteResult`.
- `{T}.dispatch_component(interaction: discord_http.Interaction, config: discord_http.Config) -> http.Response`
  — builds the `EventInput` and `ctx = discord_http.Context.from_interaction(interaction)`, loads
  the record, matches `record.ui` to a UI type, decodes the state, calls
  `discord_http.ui_update(ctx, state, input)` and applies the returned `Update` with
  `discord_http.apply_ui_update`.
- `{T}.dispatch_command(interaction: discord_http.Interaction, config: discord_http.Config) -> http.Response`.
- `{T}.dispatch_background(interaction: discord_http.Interaction, config: discord_http.Config) -> ()`.
- `{T}.route(interaction: discord_http.Interaction, config: discord_http.Config) -> http.Response`.
- `{T}.sync(scope: discord_http.Scope) -> bool` — `discord_http.sync(config, {T}.manifest(), scope)`
  with ambient `discord_http.Settings`; needs `http.Client` and `discord_http.Settings`.
- `{T}.run(port: u16) -> u8` — calls
  `discord_http.run(discord_http.config(), {T}.manifest(), port)` (sync when the first argument is
  `sync`, else serve); needs `discord_http.Settings` plus the runtime services.
- `layer {T}.Background: discord_http.BackgroundHandler` — needs
  `{T}`, `discord_http.Session`, `discord_http.Store`, `discord_http.Rest`, `std.sys.Clock`, `std.Log`,
  `discord_http.Settings`.
- `layer {T}.App: http.App` — needs `{T}`, `discord_http.Session`,
  `discord_http.Store`, `discord_http.Rest`, `discord_http.Background`, `std.sys.Clock`, `std.Log`,
  `discord_http.Settings`.

Both layers are parameterless and read the config from `discord_http.Settings`, so provide one
(`discord_http.Settings = discord_http.Settings.Fixed(config)`, `.Env`, `.File(path)`, `.Toml(text)`
or `.Json(text)`). Tests call `discord_http.ui_view(ctx, state)` / `discord_http.ui_view(ctx, state).validate(view_key)`
directly instead of the old `{T}.view_of` / `{T}.validate` helpers.

### Autocomplete

- Declare one `@discord_http.autocomplete fn city(query: str) -> Vec<discord_http.Choice>` per option
  name and point an option at it with `@discord_http.option.Option(description: "...",
  autocomplete: "city")`.
- On a type 4 interaction, the generated dispatcher keys on `"{command}:{option}"`, reads the
  focused option's partial text, calls the method, and answers type 8
  `APPLICATION_COMMAND_AUTOCOMPLETE_RESULT`.
- The runtime caps the response at `discord_http.MAX_CHOICES` (25) choices. Unknown command/option
  -> ephemeral `config.strings.unknown_command`; failed method -> ephemeral
  `config.strings.failed`.

### Context menus

`@discord_http.user_command` receives `discord_http.User`; `@discord_http.message_command` receives
`discord_http.Message`. They dispatch for interaction command types 2 and 3 (the manifest key is
`"{kind}:{name}"`), return `S` or `discord_http.Update<S>`, and participate in the same view/store
runtime as slash commands.

### Background commands

`@discord_http.command(..., background: true)`:

1. `{T}.App` immediately answers type 5 `DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE` (`flags: 64`
   only when the command also has `ephemeral: true`) and submits a
   `discord_http.BackgroundJob { interaction_json: <raw request body> }` to `discord_http.Background`.
   When the queue is full or closed it answers ephemeral `config.strings.failed`.
2. A worker started by `discord_http.serve` / `discord_http.serve_with` calls
   `discord_http.Background.take()` and `discord_http.BackgroundHandler.run(job)` (the generated
   `{T}.Background` layer). The worker enters the interaction's `discord_http.Session`, dispatches
   the command, and:
   - `S` or `Update.Render { state }`: renders the view, validates it under the interaction id
     as view key, saves the view record tagged with the UI type, and calls `discord_http.Rest.edit_original` with
     `{"flags":32768,"components":[...]}` (IS_COMPONENTS_V2 only; edit-original never carries
     EPHEMERAL).
   - `Update.Deactivate { state }`: same with all interactive components disabled and the
     state record deleted.
   - `Update.OpenModal`, `.Reply` and `.Followup`: treated as failures.
   - Failed handler, failed view, unknown command or invalid view edits the original with the
     matching `config.strings.failed` / `invalid_view` / `unknown_command` text (with
     `"flags":64` when the deferred reply was ephemeral).
3. The command method may fail (for example `fails { std.tasks.Cancelled }`); the failure is
   handled by step 2's edits.

`discord_http.serve` starts `discord_http.DEFAULT_BACKGROUND_WORKERS` (4) workers by default;
`discord_http.Background.Memory` queues `discord_http.DEFAULT_BACKGROUND_CAPACITY` (256) jobs.

## Runtime pieces

### `discord_http.Config`

```blood
pub struct Strings {
    pub expired: str = "This interaction expired."
    pub failed: str = "Something went wrong."
    pub unknown_command: str = "Unknown command."
    pub invalid_view: str = "This view could not be rendered."
}

pub struct Config {
    pub public_key: PublicKey
    pub application_id: str = ""
    pub bot_token: str = ""
    pub endpoint_path: str = "/"
    pub view_ttl_ns: u64 = DEFAULT_TTL_NS   // 3_600_000_000_000 (1 hour); 0 = no expiry
    pub strings: Strings = Strings {}
}
```

`discord_http.Config.from_hex(hex: str) -> Config fails { std.Malformed }` parses the 64-character
hex application public key; `PublicKey.from_hex` does the same for the key alone.

`discord_http.Config.from_env() -> Config needs { std.sys.Env } fails { discord_http.ConfigError }`
reads `DISCORD_PUBLIC_KEY` (required, 64 hex characters), `DISCORD_APPLICATION_ID` (required,
non-empty) and `DISCORD_BOT_TOKEN` (optional, default `""`). `DISCORD_GUILD_ID` is read by
`discord_http.run` when syncing.

`discord_http.ConfigError` is
`{ Missing { name: str }, InvalidPublicKey { reason: str }, MalformedToml { reason: str },
MalformedJson { reason: str }, InvalidField { name: str, reason: str } }` with
`ConfigError.describe() -> str` (e.g. `DISCORD_PUBLIC_KEY is required`,
`invalid DISCORD_PUBLIC_KEY: must be 64 hex characters`, `malformed TOML: line 1, column 15: ...`,
`invalid view_ttl_ns: must be a non-negative integer`).

`Config` from a file (TOML by default, JSON for `.json`):

```blood
pub fn Config.from_toml(text: str) -> Config fails { ConfigError }
pub fn Config.from_json(text: str) -> Config fails { ConfigError }
pub fn Config.from_file(path: str) -> Config needs { std.sys.Fs }
    fails { ConfigError, std.sys.IoError, std.Malformed }
```

`Config.from_toml` and `Config.from_json` accept the same keys (TOML table / JSON object):

| Key | Type | Default | Meaning |
|---|---|---|---|
| `public_key` | string, 64 hex characters | required | Ed25519 application public key |
| `application_id` | string | required, non-empty | application snowflake |
| `bot_token` | string | `""` | bot token for bot-authenticated REST calls |
| `endpoint_path` | string | `"/"` | HTTP path the interactions endpoint is mounted on |
| `view_ttl_ns` | integer | `DEFAULT_TTL_NS` | idle TTL in nanoseconds (`0` = never expires) |
| `strings` | table / object | `Strings {}` | optional `expired`, `failed`, `unknown_command`, `invalid_view` strings |

Unknown keys are ignored. Wrong types or bad values are `ConfigError.InvalidField` (`name` is the
field, or e.g. `expired` inside `strings`); a bad public key in a file is
`InvalidField { name: "public_key", reason: "must be 64 hex characters" }`; malformed documents are
`MalformedToml { reason: "line L, column C: msg" }` or `MalformedJson { reason: "..." }`;
`Config.from_file` propagates `std.sys.IoError` (missing/unreadable file) and `std.Malformed`
(non-UTF-8 bytes) from `std.sys.Fs.read_text`.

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

### `discord_http.Settings` and `discord_http.config()`

The ambient config effect read by the generated `{T}.App` / `{T}.Background` layers, `{T}.sync`
and `{T}.run`:

```blood
pub service Settings {
    fn current() -> Config
}

pub fn config() -> Config needs { Settings }

pub layer Settings.Fixed(move config: Config): Settings
pub layer Settings.Env: Settings needs { std.sys.Env } fails { ConfigError }
pub layer Settings.Toml(move text: str): Settings fails { ConfigError }
pub layer Settings.Json(move text: str): Settings fails { ConfigError }
pub layer Settings.File(move path: str): Settings needs { std.sys.Fs }
    fails { ConfigError, std.sys.IoError, std.Malformed }
```

`Fixed` answers a clone of the config; `Env`, `Toml`, `Json` and `File` load and parse their config
**once at provide time** (the layer's `let` step), so later `discord_http.config()` calls never
re-read the environment or the file. The failing layers make the enclosing `provide` fail with
those errors, so the caller either handles them (`try { provide { ... } { ... } } catch { ... }`) or
propagates them.

Provide exactly one Settings layer in the root `provide` block, for example:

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

`discord_http.Defaults` does **not** include a `Settings` layer. When using `Settings.Env` in a
native bot that forks background workers, note that the default `std.sys.Env` (`std.sys.SystemEnv`)
reaches the non-`shareable` `std.sys.EnvSys` extern service, which Blood refuses inside a worker
fork; provide `std.sys.Env.Snapshot` (a shareable snapshot of the environment) or read the config
before the `provide` and use `Settings.Fixed(config)`.

### `discord_http.Store` and `discord_http.ViewRecord`

`discord_http.Store` is a shareable service with:

- `get(key: str, now_ns: i64) -> Option<str>`
- `put(key: str, value: str, now_ns: i64, ttl_ns: u64)`
- `delete(key: str)`

Helpers: `Store.load_record(key, now_ns) -> Option<ViewRecord>`,
`Store.save_record(key, record, now_ns, ttl_ns)` and `Store.delete_record(key)`.
`discord_http.Store.Memory` is the in-process layer (`std.sync.Shared<std.sync.Mutex<Map<str,
StoredEntry>>>`), safe across `PoolTasks` forks and fresh per `provide` block in tests.
`discord_http.Store.Host(move preloaded: Option<str>)` is the wasm/Workers layer: `get` returns the
value the JS glue preloaded for the request's view key (honoring the record's `expires_at_ns`),
and `put`/`delete` queue host KV writes through `discord_http.HostCalls`. Other layers (for example a
SQLite/Postgres/database-backed layer) can implement the same service.

A `ViewRecord` persists: `view_key`, `ui` (the full type path of the UI state type that
`state_json` decodes into, e.g. `my_bot.Counter`; empty for records written before the per-UI
design), `state_json`, `rendered_json`, `memo_json`, `created_ns`, `updated_ns`, `expires_at_ns`,
`message_id`, `channel_id`, `closed`.
`DEFAULT_TTL_NS` is one hour; `expires_at_ns == 0` means no expiry. A missing or expired record
answers ephemeral `config.strings.expired`.

### `discord_http.Rest`

```blood
pub service Rest {
    fn edit_original(application_id: str, token: str, payload_json: str) -> bool
    fn followup(application_id: str, token: str, payload_json: str) -> bool
    fn delete_original(application_id: str, token: str) -> bool
    fn edit_original_files(application_id: str, token: str, payload_json: str, files: Vec<FileUpload>) -> bool
    fn followup_files(application_id: str, token: str, payload_json: str, files: Vec<FileUpload>) -> bool
    fn edit_message(bot_token: str, channel_id: str, message_id: str, payload_json: str) -> bool
    fn delete_message(bot_token: str, channel_id: str, message_id: str) -> bool
    fn edit_message_files(bot_token: str, channel_id: str, message_id: str, payload_json: str, files: Vec<FileUpload>) -> bool
}
```

`discord_http.Rest.Http` implements it over `http.Client` against
`discord_http.REST_BASE = "https://discord.com/api/v10"`:

- `PATCH /webhooks/{application_id}/{token}/messages/@original` (`edit_original`,
  `edit_original_files`)
- `POST /webhooks/{application_id}/{token}` (`followup`, `followup_files`)
- `DELETE /webhooks/{application_id}/{token}/messages/@original` (`delete_original`)
- `PATCH /channels/{channel_id}/messages/{message_id}` (`edit_message`, `edit_message_files`)
- `DELETE /channels/{channel_id}/messages/{message_id}` (`delete_message`)

The `*_files` variants send `multipart/form-data` with a `payload_json` part and `files[n]` parts
(see [File attachments](#file-attachments)); with an empty `files` vector they fall back to the
JSON body.
The bot-token channel-message methods set `Authorization: Bot {bot_token}` and
`User-Agent: {discord_http.BOT_USER_AGENT}` (the webhook methods authenticate with the URL's
interaction token).
Non-2xx, transport or invalid-header failures answer `false`; the runtime logs and falls back to
`config.strings.failed` where applicable.

URL helpers: `discord_http.rest_webhook_url(application_id, token)`,
`discord_http.rest_original_url(application_id, token)` and
`discord_http.rest_channel_message_url(channel_id, message_id)`.

`discord_http.Rest.Host` implements `Rest` over `discord_http.HostCalls` for wasm hosts: each call
queues the request through the host seam (`rest_request`, `rest_request_auth` or
`rest_request_files`) and answers `true` (the JS glue performs the `fetch` after the wasm call
returns).

### File attachments

A `discord_http.FileUpload` is one uploaded file:

```blood
pub struct FileUpload {
    pub filename: str = ""
    pub description: str = ""
    pub content_type: str = ""
    pub data: Vec<u8> = []
}
```

Attach files to a message reply via `MessageData.files` (default `[]`), the builders
`discord_http.MessageData.with_file`, `discord_http.Reply.with_file` or
`discord_http.view_reply_with_files(view, view_key, files)`, and read them back with
`discord_http.Reply.files(reply)`:

```blood
let reply: discord_http.Reply = discord_http.view_reply_with_files(
    discord_http.view()
        .text("Result")
        .media_gallery(["attachment://pod_0.webp"]),
    "view-key",
    [
        discord_http.FileUpload {
            filename: "pod_0.webp",
            description: "Main result",
            content_type: "image/webp",
            data: image_bytes,
        },
    ],
)
```

Or chain on any message reply: `discord_http.Reply.text("Result").with_file(file)`. Adding a file
to a non-message reply (`Reply.pong()`, etc.) turns it into a `CHANNEL_MESSAGE_WITH_SOURCE` reply.
Inside components reference files as `attachment://<filename>` (Media Gallery, File, Thumbnail).

Serialization:

- `Reply.to_json()` / `MessageData.to_json()` stays the JSON payload; when `files` is non-empty it
  includes Discord's `attachments` array:
  `"attachments":[{"id":0,"filename":"pod_0.webp","description":"Main result"}]` (`description`
  is omitted when empty).
- `Reply.to_response()` returns `http.Response { status: 200, content_type: "multipart/form-data;
  boundary=<boundary>", body: http.Body.Bytes(body) }` when files are present, with a
  `payload_json` part (`Content-Type: application/json`) holding the same reply JSON and one
  `files[n]` part per file (`Content-Disposition: form-data; name="files[n]";
  filename="<filename>"`, `Content-Type: <content_type>` or `application/octet-stream`).

The pure encoder is public for tests and custom callers:
`discord_http.encode_multipart_form(payload_json: str, files: Vec<FileUpload>) -> (str, Vec<u8>)`
returns `(content_type, body)`, and `discord_http.multipart_boundary(payload_json, files) -> str`
chooses the boundary.
The boundary starts as `----blood-discord-http-boundary` and appends `1`, `2`, ...
until it
occurs nowhere in `payload_json` or any file's filename, content type or data (deterministic, no
randomness).
Parts are separated by CRLF and the body ends with `--<boundary>--\r\n`. `"`, CR and LF in
the filename/content-type parameters are percent-encoded (`%22`, `%0D`, `%0A`).

`Update.Followup` with a file-bearing reply calls `Rest.followup_files` (JSON `Rest.followup`
otherwise); `Update.Reply` with files answers multipart through `Reply.to_response()`.

### Bot-token message edits

After the 15-minute interaction token expires (or on a timer), edit or delete a message with the
bot token instead of the interaction token:

- `discord_http.Rest.edit_message(bot_token, channel_id, message_id, payload_json) -> bool` —
  `PATCH https://discord.com/api/v10/channels/{channel_id}/messages/{message_id}` with
  `Authorization: Bot {bot_token}`, `User-Agent: {discord_http.BOT_USER_AGENT}` and
  `Content-Type: application/json`.
- `discord_http.Rest.delete_message(bot_token, channel_id, message_id) -> bool` — `DELETE` on the
  same URL with the same headers.
- `discord_http.Rest.edit_message_files(bot_token, channel_id, message_id, payload_json, files) ->
  bool` — the multipart/form-data variant.

For example, to disable a message's components later:

```blood
let payload: str = "{\"flags\":32768,\"components\":[...disabled components...]}"
let edited: bool = discord_http.Rest.edit_message(config.bot_token, channel_id, message_id, payload)
```

On Workers, `Rest.Host` queues these through `HostCalls.rest_request_auth` (JSON) and
`HostCalls.rest_request_files` (multipart, with the `authorization` parameter); `workers/glue.js`
sends the `Authorization` header and builds `multipart/form-data` with `FormData` (`payload_json` +
a `files[0]` Blob) when the host recorded a file request.
Ephemeral messages cannot be edited by bot token — only by the interaction token before it
expires.

### `discord_http.Session` and `discord_http.Context`

`Session` has `current() -> Context`, `enter(move ctx: Context)`, `leave()`.
`discord_http.context()` needs `discord_http.Session` and returns the current `Context`:
`interaction_id`, `application_id`, `kind`, `token`, `user_id`, `username`, `guild_id`,
`channel_id`, `message_id`, `locale`, `guild_locale`, `app_permissions`, and the raw
`interaction`. The generated `App`/`Background` layers enter and leave it around dispatch.
`Session.Jobs` keeps a per-`std.tasks.job_id()` table; `Session.Live(ctx)` holds one fixed
context.

### `discord_http.Background`

```
submit(job: BackgroundJob) -> bool   // never blocks; false when full or closed
take() -> BackgroundJob fails { BackgroundClosed }  // blocks, wakes on close
close()
```

- `BackgroundJob { interaction_json: str }`
- `BackgroundClosed {}`
- `BackgroundHandler { run(job: BackgroundJob) }` — generated `{T}.Background` implements it.
- `Background.Memory` uses a `std.sync.Channel<BackgroundJob>` of capacity 256.
- `Background.Host` is the wasm/Workers layer: `submit` queues the raw interaction JSON with
  `host_background_submit` and answers `true`, `take` fails `BackgroundClosed`, and `close` is a
  no-op. The JS glue runs the `handle_background` export in `ctx.waitUntil`.
- `DEFAULT_BACKGROUND_WORKERS = 4`, `DEFAULT_BACKGROUND_CAPACITY = 256`.

Helpers in `discord/background.blood`: `background_decode(interaction_json)`,
`background_view_payload(view, view_key)`, `background_text_payload(text, ephemeral)`,
`background_edit_text`, `background_fail`, `background_unknown`, `background_render`,
`background_deactivate`, `background_apply_update`, `background_unavailable_response`.

### `discord_http.Reply` and wire types

- Response types (`InteractionResponseType.code`): Pong 1, ChannelMessageWithSource 4,
  DeferredChannelMessageWithSource 5, DeferredUpdateMessage 6, UpdateMessage 7,
  AutocompleteResult 8, Modal 9.
- Flags: `FLAG_EPHEMERAL = 64`, `FLAG_IS_COMPONENTS_V2 = 32768`.
- Builders: `Reply.pong()`, `Reply.text(content)`, `Reply.ephemeral(content)`,
  `Reply.defer_message(ephemeral)`, `Reply.defer_update()`, `Reply.update_text(content)`,
  `Reply.autocomplete(choices)`, `Reply.modal(custom_id, title, components)`,
  `Reply.with_file(file)`, `Reply.to_json()`, `Reply.to_response()`.
- View helpers: `view_reply(view, view_key)`, `view_update(view, view_key)`,
  `view_reply_with_files(view, view_key, files)`, `view_components(view, view_key)`,
  `Reply.message_payload_json(reply)`, `Reply.files(reply)`.
- File types/encoding: `discord_http.FileUpload`, `MessageData.files`, `MessageData.with_file`,
  `encode_multipart_form(payload_json, files) -> (str, Vec<u8>)`,
  `multipart_boundary(payload_json, files) -> str` (see [File attachments](#file-attachments)).

### `discord_http.Scope`

`discord_http.Scope.Global` or `discord_http.Scope.Guild { id }` selects the command registration scope.

## Native serve and sync

### `discord_http.serve` and `discord_http.serve_with`

```blood
pub fn serve(port: u16) -> () needs {
    http.App, Background, BackgroundHandler, std.tasks.Tasks,
    std.sys.Net, std.sys.Poll, std.sys.Clock, std.Log,
} fails { std.sys.IoError, http.RouteConflict }

pub fn serve_with(port: u16, options: ServeOptions) -> () needs {
    http.App, Background, BackgroundHandler, std.tasks.Tasks,
    std.sys.Net, std.sys.Poll, std.sys.Clock, std.Log, http.Client,
} fails { std.sys.IoError, http.RouteConflict }

pub fn run(config: Config, manifest_json: str, port: u16) -> u8 needs {
    std.sys.Env, std.sys.Stdio, http.Client, http.App, Background, BackgroundHandler,
    std.tasks.Tasks, std.sys.Net, std.sys.Poll, std.sys.Clock, std.Log,
}

pub fn run_args(config: Config, manifest_json: str, port: u16, args: Vec<str>) -> u8 needs { ...same... }
```

```blood
pub bundle Defaults = {
    std.Log.Null, Session.Jobs, Store.Memory, Rest.Http, Background.Memory, http.Client.Host,
}

pub struct ServeOptions {
    pub addr: u32 = http.LOOPBACK        // 127.0.0.1
    pub workers: u64 = 4                // DEFAULT_BACKGROUND_WORKERS
    pub drain_ms: u64 = 5000
    pub sync: Option<SyncOptions> = Option.None
}

pub struct SyncOptions {
    pub config: Config
    pub manifest_json: str
    pub scope: Scope
}
```

- `discord_http.Defaults` is the bundle a normal native bot provides in its root `provide` block
  alongside its live layer, a `discord_http.Settings` layer and the generated `App` / `Background`
  layers:
  `provide { discord_http.Defaults, discord_http.Settings = discord_http.Settings.Fixed(config), MyBotLive, MyBotUi.App, MyBotUi.Background } { ... }`.
  Because it includes `http.Client.Host`, `std.sys.Host` and `std.tasks.PoolTasks` come with it (do
  not list them again; that is `ambiguous_provider`). Apps wanting a different logger, store,
  REST layer or client provide those explicitly instead of `Defaults`.
- `discord_http.run(config, manifest_json, port)` is the one-call CLI: `sync` as the first argument
  syncs the manifest (guild scope when `DISCORD_GUILD_ID` is set and non-empty, global otherwise)
  and returns 0/1, printing `discord: commands synced` / `discord: command sync failed` (and
  `discord: DISCORD_BOT_TOKEN is required for sync` when the token is empty); otherwise it prints
  `discord: listening on 127.0.0.1:{port}` and calls `serve(port)`, mapping `IoError` to
  `discord: server failed: {kind}` and `RouteConflict` to `discord: route conflict` (return 1).
  `run_args` is the testable form taking the argument list.
- `{T}.run(port)` is the derive-generated wrapper around
  `discord_http.run(discord_http.config(), {T}.manifest(), port)` (it needs
  `discord_http.Settings`).
- `discord_http.serve(port)` serves `http.App` on `127.0.0.1:port` with 4 background workers,
  `drain_ms = 5000`, and **no automatic command sync**.
- `discord_http.serve_with(port, options)` adds explicit `addr` (`http.LOOPBACK` or
  `http.ANY_ADDR`), worker count, drain time, and an optional pre-serve sync. When
  `options.sync` is `Some(SyncOptions { config, manifest_json, scope })`, `discord_http.sync` runs
  first; a failed sync is logged and the server still starts.
- `serve` / `serve_with` open a `scope`, fork one worker per `workers` running
  `Background.take()` -> `BackgroundHandler.run(job)` until `BackgroundClosed`, `defer`
  `Background.close()` and join the workers, then call `http.serve_with(port, http.ServeOptions
  { addr, drain_ms }, |_ms| TickAction.Continue)`.
- `http.Client.Host` is a bundle equal to `{ std.sys.Host, std.tasks.PoolTasks,
  http.DnsLookup, http.Client.Live }`. Provide it once in the root `provide` block; listing
  `std.sys.Host` or `std.tasks.PoolTasks` next to it is an `ambiguous_provider` error.
- `discord_http.Background.Memory` must be provided because `{T}.App` needs `discord_http.Background`.
- Native `http.serve_with` has no TLS setup here; run it behind a reverse proxy or tunnel
  (cloudflared, nginx, etc.) or use `pkg/http/tls` (early pre-alpha/unaudited) yourself.
- The server listens on plain HTTP; set `PORT` (default 8080 in the example).

### Command sync

```blood
pub fn sync(config: Config, manifest_json: str, scope: Scope) -> bool needs { http.Client }
```

- `Scope.Global`: `PUT https://discord.com/api/v10/applications/{application_id}/commands`
- `Scope.Guild { id }`: `PUT
  https://discord.com/api/v10/applications/{application_id}/guilds/{id}/commands`
- Headers: `Authorization: Bot {bot_token}`, `User-Agent: {discord_http.BOT_USER_AGENT}`
  (`DiscordBot (https://github.com/kyza/blood-discord-http, 0.1.0)`), `Content-Type:
  application/json`.
- Returns `true` on 2xx, `false` on a transport error, invalid header, or non-2xx.
- `{T}.sync(scope)` wraps `discord_http.sync(discord_http.config(), {T}.manifest(), scope)` (it
  needs `discord_http.Settings`).
- Guild registration is instant; global commands propagate via Discord's read-repair and can
  take time to appear. Discord also rate-limits command registration (200 creates/day/guild
  per its docs), so register a guild while iterating.

## Cloudflare Workers

`examples/counter_workers/` is a real Cloudflare Workers adapter: a Blood `wasm32-unknown-unknown`
package (`counter_workers`) exporting the Discord interaction handler, the JS glue that
provides the host imports and drains queued effects, `wrangler.toml`, a sync script and a Node
harness. Full details are in
[examples/counter_workers/README.md](../examples/counter_workers/README.md).

### How the glue works

- **Build:** `blood build counter_workers.main --target wasm32-unknown-unknown --emit cdylib
  -o counter_workers.wasm` with `BLOOD_WASM_LD` pointing at `wasm-ld` (not on `PATH` here).
  The module exports `handle` and `handle_background` plus `memory`, `__wasm_call_ctors`,
  `blood_alloc` and `blood_free`.
- **ABI (host-owned out buffer):**
  - `@export("handle") pub fn handle(headers: [u8], body: [u8], preloaded: [u8], mut out: [u8]) -> u32`
  - `@export("handle_background") pub fn handle_background(interaction_json: [u8], mut out: [u8]) -> u32`
  - Slices cross as `(ptr, len)`. The export returns the envelope size written, or the size
    needed when `out` is too small (two-call protocol). The envelope is:
    `u16 LE status` (bytes 0-1), two reserved zero bytes (bytes 2-3), then the response body
    bytes (bytes 4..). `glue.js` maps status 200 to `application/json` and other statuses to
    `text/plain; charset=utf-8`.
  - `headers` is the raw header block text (`Name: value\r\n` lines); the Blood export feeds it
    to `http.call(.Post, "/", headers_text, body_text)`.
- **Host imports** (`shareable extern service Host` in `main.blood`, module `env` in JS):
  `host_now_ns() -> u64`, `host_store_put(key, value, ttl_ns)`, `host_store_delete(key)`,
  `host_rest_request(method, url, body)`,
  `host_rest_request_auth(method, url, authorization, body)`,
  `host_rest_request_files(method, url, authorization, payload_json, filename, content_type, data)`,
  `host_background_submit(interaction_json)`. Slices are `(ptr, len)`. Host calls only record
  effects: the async work happens after wasm returns.
- **Library seam:** `discord_http.HostCalls` (`discord/host.blood`) is implemented by the example's
  `HostBridge` layer over the extern service. The library layers over it are:
  - `discord_http.HostClock: std.sys.Clock` — Blood 0.0.20's `Clock.Live.now`/`wall` return 0 on
    wasm32-unknown-unknown, so the host clock import is required.
  - `discord_http.Store.Host(move preloaded: Option<str>): Store` — `get` returns the preloaded KV
    value for the request's view key (unless the record is expired), `put`/`delete` queue host
    KV writes.
  - `discord_http.Rest.Host: Rest` — queues `PATCH`/`POST`/`DELETE` to the Discord webhook URLs via
    `rest_request`, bot-token channel message edits/deletes via `rest_request_auth`, and
    multipart file requests via `rest_request_files`, answering `true`.
    The glue's `applyEffects` builds a `FormData` with `payload_json` and a `files[0]` Blob for
    file requests, sets the `authorization` header when present, and `fetch()`es it.
  - `discord_http.Background.Host: Background` — `submit` calls `host_background_submit` and answers
    `true`; `take` fails `BackgroundClosed`; `close` is a no-op.
- **File uploads on Workers:** the host seam carries one file per request (`files[0]`); the
  `/upload` example command returns an `Update.Followup` with a `Reply.with_file(...)` and the
  Node harness asserts the queued `fetch()` gets a `FormData` with `payload_json` + `files[0]`
  (`pod_0.webp`, `image/webp`).
  Use `Rest.Http` (native) for multi-file requests.
- **KV preload:** Workers KV is async and Blood wasm cannot await, so the JS glue computes the
  view key before calling wasm and awaits the KV read: `interaction.id` for type 2 commands,
  the prefix before `:` of `data.custom_id` for types 3 and 5, and nothing for types 1 and 4.
  It passes the value in `preloaded`; after wasm returns it awaits the queued KV
  puts/deletes (TTL converted to KV's `expirationTtl` in seconds, minimum 60) and the queued
  `fetch()` REST calls.
- **Background commands:** `discord_http.Background.Host.submit` queues the raw interaction JSON and
  the App answers type 5 immediately. The Worker schedules `ctx.waitUntil(task)`: the task calls
  the second wasm export `handle_background(interaction_json, out)`, then awaits the queued KV
  writes and the `PATCH .../messages/@original` fetch.
- **Wasm build size (this example):** 1,082,808 bytes raw / 350,933 bytes `gzip -9`.

### KV setup, deploy and endpoint

```sh
cd examples/counter_workers
wrangler kv namespace create STORE
# put the printed id into wrangler.toml [[kv_namespaces]] id (binding is STORE)
npx wrangler deploy
```

`wrangler.toml` uses `main = "workers/index.js"`, a `compatibility_date`, and the `STORE` KV
binding with a placeholder id. Wrangler bundles the `.wasm` import as a `WebAssembly.Module`;
`workers/index.js` calls `createWorker(wasmModule)` once at module top level, which instantiates
the wasm and calls `__wasm_call_ctors()` once.

Set the Discord application's **Interactions Endpoint URL** to the Worker URL
(`https://<name>.<subdomain>.workers.dev/`). Discord sends a signed PING; the Worker returns
`200 application/json` `{"type":1}`.

Register the commands with the sync script (requires `DISCORD_APPLICATION_ID` and
`DISCORD_BOT_TOKEN`; `DISCORD_GUILD_ID` registers guild commands instead of global ones):

```sh
cd examples/counter_workers
node workers/sync.mjs
```

The native equivalent is `examples/counter`'s `blood run counter_bot.main -- sync`.

### Limits

- **CPU time:** Cloudflare Workers Free is **10 ms CPU per request**; Paid is **30 s CPU per
  request** by default (up to 5 min). Ed25519 verification is ~0.12 ms, plus JSON/view work.
- **`ctx.waitUntil()`:** keeps the Worker alive for up to **30 s** after the response. The
  initial type 5 answer is returned immediately; `handle_background` and its `PATCH @original`
  run under `waitUntil`.
- Discord requires the initial interaction response within 3 seconds; the deferred type 5
  response avoids that limit for background work.
- KV is eventually consistent and last-write-wins; `expirationTtl` has a 60-second minimum.
- `Rest.Host` answers `true` before the async fetch runs; non-2xx responses are logged by the
  glue (`counter_workers: <METHOD> <url> -> <status>`).

### Local test harness

```sh
cd examples/counter_workers
BLOOD_WASM_LD=/home/kyza/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/gcc-ld/wasm-ld \
  blood build counter_workers.main --target wasm32-unknown-unknown --emit cdylib -o counter_workers.wasm
node workers/test.mjs
```

The harness loads the built wasm, provides the host imports through the real glue, mocks KV
with an async `Map`, replaces `fetch` with a recorder, signs requests with Node Web Crypto
Ed25519, and covers PING, `/counter start=5`, button clicks, no-op type 6, modal open/submit,
401 on an invalid signature, expired state, the background `/slow` PATCH flow, and the `/upload`
file followup (`FormData` with `payload_json` and a `files[0]` Blob).

## Components V2

The only component system emitted is **Components V2**: every message sent by the runtime
sets `IS_COMPONENTS_V2` (`32768`) in `flags` (plus `EPHEMERAL` = `64` when ephemeral).
Legacy embeds/action rows are not emitted; `discord_http.row(...)` is a Components V2 Action Row
(type 1) holding buttons or one select.

`discord_http.View` is built with `discord_http.view()` and fluent `View.*` methods:

- `text(content)` (Text Display 10)
- `row(children: Vec<Component>)` (Action Row 1)
- `container(children)` (Container 17)
- `section(content, accessory)` (Section 9)
- `separator()` (Separator 14)
- `thumbnail(url)` (Thumbnail 11)
- `media_gallery(urls)` / `media_gallery_items(items)` (Media Gallery 12)
- `file(url)` (File 13)
- `collapsible(items)` (Collapsible 24)
- `overflow_menu(groups)` / `overflow_menu_items(items)` (Overflow Menu 25)
- `add(component)`, `raw(json)`, `ephemeral(on)`, `memo(key, build)`

Component constructors include:

- content/layout: `discord_http.text`, `discord_http.separator`, `discord_http.separator_styled`,
  `discord_http.thumbnail`, `discord_http.media_gallery`, `discord_http.media_gallery_items`,
  `discord_http.gallery_item`, `discord_http.gallery_item_description`, `discord_http.file`,
  `discord_http.raw_component`, `discord_http.row`, `discord_http.container`, `discord_http.section`,
  `discord_http.collapsible`, `discord_http.collapsible_item`, `discord_http.collapsible_item_description`,
  `discord_http.overflow_menu`, `discord_http.overflow_group`, `discord_http.overflow_group_labeled`
- buttons: `discord_http.button(label, event)`, `discord_http.button_style(label, event, style)` with
  `ButtonStyle.Primary/Secondary/Success/Danger/Link/Premium`, `discord_http.link_button(label,
  url)`
- selects: `discord_http.string_select(placeholder, options, event)`,
  `discord_http.user_select`, `discord_http.role_select`, `discord_http.mentionable_select`,
  `discord_http.channel_select`, with options from `discord_http.option(label, value)` /
  `discord_http.option_description(label, value, description)` and `SelectOption.with_emoji` /
  `SelectOption.selected`
- overflow menus: `discord_http.menu_item(label, event)`, `discord_http.menu_item_style(label, event,
  style)`, `discord_http.menu_link(label, url)`
- modifiers on `Component`: `with_style`, `disabled`, `with_disabled`, `spoiler`,
  `with_description`, `with_placeholder`, `with_range`, `with_required`, `with_length`,
  `with_channel_types`, `with_accent`, `with_emoji`, `with_file_types`, `with_size`

Serialization: `View.components_json(view, view_key)` emits the JSON array with every
event-bound `custom_id` resolved as `"{view_key}:{event_code}"`; `View.flags(view)` returns
`32768` or `32832`; `View.disable_interactive(view)` disables every interactive component
recursively.

### Modals

`discord_http.modal(title, event)` takes a title (max 45 chars) and an event value; the modal's
`custom_id` is `"{view_key}:{event_code}"`. Chain `.label("Title", child)`,
`.described_label("Title", "Description", child)`, `.add(child)` or `.with_title(title)`.

Modal-capable inputs: `discord_http.label`, `discord_http.label_described`, `discord_http.text_input`,
`discord_http.text_input_paragraph`, `discord_http.text_input_style`, `discord_http.file_upload`,
`discord_http.radio_group`, `discord_http.checkbox_group`, `discord_http.checkbox`, `discord_http.color_picker`,
plus field-named helpers (`text_input_field`, `text_input_paragraph_field`,
`string_select_field`, `user_select_field`, `role_select_field`, `mentionable_select_field`,
`channel_select_field`, `file_upload_field`, `radio_group_field`, `checkbox_group_field`,
`checkbox_field`, `color_picker_field`). A field-named input binds its `custom_id` to the
event variant field of the same name, so a submit fills `RenameSubmit { title }` from the
`title` input.

`discord_http.Modal.validate(modal, view_key)` checks modal limits; an invalid modal answered by
`Update.OpenModal` produces ephemeral `config.strings.invalid_view`.

### Limits

`discord_http.View.validate(view, view_key)` and `discord_http.Modal.validate(modal, view_key)` are the
single implementation of Discord's limits, used by the runtime before every send and by
`discord_http.ui_view(ctx, state).validate(view_key)` in tests. Violations are never sent: the runtime
logs them and answers ephemeral `config.strings.invalid_view`.

Constants in `discord/limits.blood`:

| Constant | Value | Limit |
|---|---:|---|
| `MAX_COMPONENTS` | 40 | total components on a message, including children, accessories, Label children, collapsible/Menu Action Items |
| `MAX_TEXT_CHARS` | 4000 | total characters across all Text Display content in a message or modal |
| `MAX_ROW_CHILDREN` | 5 | children in one Action Row (buttons/overflow menus, or one select) |
| `MAX_SELECT_OPTIONS` | 25 | options in one String Select |
| `MAX_MODAL_CHILDREN` | 5 | top-level components in a modal (min 1) |
| `MAX_CUSTOM_ID_LEN` | 100 | characters in a `custom_id` (`view_key:event_code` included) |
| `MAX_BUTTON_LABEL` | 80 | characters in a Button label (and Menu Action Item label) |
| `MAX_LABEL` | 45 | characters in a Label label and a modal title |
| `MAX_DESCRIPTION` | 100 | characters in a Label description and a Menu Action Item description |
| `MAX_OVERFLOW_ITEMS` | 8 | Menu Action Items across all groups of one Overflow Menu |
| `MAX_COLLAPSIBLE_ITEMS` | 10 | items in one Collapsible |
| `MAX_COMMAND_OPTIONS` | 25 | options in one application command (and subcommands in a group) |
| `MAX_CHOICES` | 25 | choices in one enum option / autocomplete response |

`discord_http.Violation` variants report the observed and allowed values: `TooManyComponents`,
`TextTooLong`, `RowTooWide`, `RowEmpty`, `RowSelectNotAlone`, `SelectTooManyOptions`,
`ModalTooManyChildren`, `ModalTooFewChildren`, `ModalTitleTooLong`, `CustomIdTooLong`,
`ButtonLabelTooLong`, `MenuItemLabelTooLong`, `LabelTooLong`, `DescriptionTooLong`,
`OverflowMenuTooWide`, `CollapsibleTooManyItems`, `RawInvalid`; `Violation.describe()`
renders a human-readable message.

Note that `discord_http.ui_view(ctx, state).validate("")` passes an empty view key, so it checks
everything except the `custom_id` length as rendered with a real interaction id; the runtime
validates again with the actual view key before sending.

## Testing with the testkit

`discord/testkit.blood` is part of the library and safe to use from consumer tests. It
provides:

```blood
pub const TEST_APPLICATION_ID: str = "222"
pub const TEST_BOT_TOKEN: str = "bot-token"
pub const TEST_INTERACTION_TOKEN: str = "tok"
pub const TEST_TIMESTAMP: str = "1234567890"

pub fn test_config(seed: [u8; 32]) -> Config
pub fn signed_headers(seed: [u8; 32], timestamp: str, body: str) -> str
pub fn slash_body(view_key: str, name: str, options_json: str) -> str
pub fn component_body(view_key: str, event_code: str, component_type: u64, values_json: str) -> str
pub fn modal_submit_body(view_key: str, event_code: str, fields_json: str) -> str
pub fn autocomplete_body(name: str, focused_option: str, partial: str) -> str
pub fn response_json(res: http.Response) -> str
```

- `test_config(seed)` returns a `Config` whose Ed25519 public key is derived from `seed` and
  whose `application_id` is `TEST_APPLICATION_ID` (`"222"`).
- `signed_headers(seed, timestamp, body)` signs `timestamp ++ body` with `seed` and returns
  `X-Signature-Ed25519: <hex>\r\nX-Signature-Timestamp: <timestamp>\r\n`.
- `slash_body(view_key, name, options_json)` builds a type 2 interaction whose `id` (view key)
  is `view_key`, with command `name` and a raw JSON array of options. Options are written as
  Discord sends them, e.g.
  `[{"type":4,"name":"start","value":3}]` or
  `[{"type":3,"name":"city","value":"Paris"}]`.
- `component_body(view_key, event_code, component_type, values_json)` builds a type 3
  interaction with `custom_id = "{view_key}:{event_code}"`, a message object, `component_type`
  and raw `values_json` (e.g. `"[]"` for buttons, `"[\"a\"]"` for selects).
- `modal_submit_body(view_key, event_code, fields_json)` builds a type 5 interaction with
  `custom_id = "{view_key}:{event_code}"`, `data.components = fields_json` and the message
  object (so a `Render` answers type 7, as for a modal opened from a component).
- `autocomplete_body(name, focused_option, partial)` builds a type 4 interaction with the
  STRING option `focused_option` focused and `partial` as its value.
- `response_json(res)` returns the body text of an `http.Response` (empty for non-text).

Typical test wiring (from `examples/counter/counter_tests.blood`):

```blood
priv const TEST_SEED: [u8; 32] = [5u8; 32]

priv fn config() -> discord_http.Config {
    discord_http.test_config(TEST_SEED)
}

priv fn post(body: str) -> http.Response needs { http.App } {
    http.call(.Post, "/", discord_http.signed_headers(TEST_SEED, discord_http.TEST_TIMESTAMP, body), body)
}

test "slash /counter renders the initial counter view" {
    let cfg: discord_http.Config = config()
    provide {
        std.Log.Null,
        std.tasks.Tasks = std.tasks.Tasks.Deterministic,
        discord_http.Settings = discord_http.Settings.Fixed(cfg),
        discord_http.Session = discord_http.Session.Jobs,
        discord_http.Store.Memory,
        discord_http.Rest.Http,
        discord_http.Background.Memory,
        http.Client.Stub(http.ClientStubConfig.empty()),
        std.sys.Clock.Fixed,
        CounterLive,
        CounterUi.App,
    } {
        let body: str = discord_http.slash_body(
            "1001",
            "counter",
            "[{\"type\":4,\"name\":\"start\",\"value\":3}]",
        )
        let res: http.Response = post(body)
        assert res.status == 200u16
        assert res.content_type == "application/json"
        let text: str = discord_http.response_json(res)
        assert text.starts_with("{\"type\":4,\"data\":{\"flags\":32768,\"components\":[")
        assert text.contains("Count: 3")
        assert text.contains("\"custom_id\":\"1001:Increment\"")
    }
}
```

Test notes:

- `discord_http.Store.Memory` is fresh per `provide` block, so each test starts with no views.
- `std.sys.Clock.Fixed` is a stateless zero clock (good for expiry-free tests);
  `std.sys.Clock.Test` (with `std.sys.Clock.Test.advance(...)`) lets you drive TTL expiry.
- `std.tasks.Tasks.Deterministic` runs forks inline and works for the example's
  `std.tasks.sleep`; `std.tasks.PoolTasks` is the real multithreaded pool.
- For background commands: `http.ClientStubCtrl.on_patch(path, status, body)` registers the
  edit-original response, `http.call` returns `{"type":5}`, then take the queued job with
  `discord_http.Background.take()?`, call `discord_http.BackgroundHandler.run(job)` (provided by
  `CounterUi.Background`), and inspect `http.ClientStubCtrl.requests()` (method, URL,
  `.Json { data }` body). The edit URL is
  `https://discord.com/api/v10/webhooks/{application_id}/{token}/messages/@original`.
- `discord_http.ui_view(ctx, state).validate("")` checks a state's rendered view against the limits
  without sending anything (build `ctx` with `discord_http.Context {}` or
  `discord_http.Context.from_interaction(interaction)`); `discord_http.Settings =
  discord_http.Settings.Fixed(config)` supplies
  the config to the parameterless `{T}.App` / `{T}.Background` layers.
- `discord_http.component_event_input(interaction)` / `discord_http.modal_event_input(interaction)`
  build the `EventInput` and `discord_http.load_input_record(input)` loads the record for its view
  key; the stored `ViewRecord.ui` is the full type path of the UI state type (e.g.
  `counter_bot.CounterState`).
- `discord_http.Config.from_hex` / `discord_http.PublicKey.verify` can be tested directly; the library's
  own tests in `discord/*_tests.blood` cover signature verification, manifest generation,
  every effect, expiry, custom strings and limits.

## The example bot

`examples/counter` is a complete native bot package (`counter_bot`) demonstrating every
feature with four independent UI types:

| File | Purpose |
|---|---|
| `examples/counter/package.blood` | Package `counter_bot`, entry `counter_bot.main`, deps `discord_http` (path `../../discord`) and `http` |
| `examples/counter/main.blood` | `CounterState`/`CounterEvent`, `PollState`/`PollEvent`, `WeatherState`/`WeatherEvent`, `SlowState`/`SlowEvent` (each with `impl discord_http.Ui`), the `CounterUi` service, `CounterLive` layer, and `main()` |
| `examples/counter/counter_tests.blood` | End-to-end tests through `http.call` with the testkit and stubs |

Commands and their UI types:

| Command | UI type | Behavior |
|---|---|---|
| `/counter start:n` | `CounterState` | Renders `**Counter**`, `Count: n (step 1)`, `+1`, `-1`, `Reset`, `Rename` buttons and a `Step` select (1/5/10). `+1`/`-1` add/subtract the step; `Rename` opens a modal that sets the title. |
| `/poll question` | `PollState` | Renders `**question**`, `Yes: N \| No: M`, `Viewing as: <ctx.username>` and `Last voter: <state.last_voter>`, plus `Yes` / `No` buttons; each vote increments its count and records `ctx.user_id` in `last_voter`. |
| `/weather city` | `WeatherState` | `@discord_http.option.Option(description: "City", autocomplete: "city")`; `@discord_http.autocomplete fn city(query)` filters a small city list case-insensitively (`ascii_lower_str` + substring). Shows `City: <city>` and a `Details` button that toggles extra text. |
| `/slow url` | `SlowState` | `@discord_http.command(..., background: true)`; answers type 5, sleeps 1000 ms with `std.tasks.sleep` in the background worker, and edits the original message to show `URL: <url>` and `Status: not fetched`; a `Toggle` button flips the status. Declares `fails { std.tasks.Cancelled }`. |

Each UI type has its own state struct, its own event enum deriving `discord_http.Event`, and its own
`impl discord_http.Ui` whose `view`/`update` take the interaction `Context` as `ctx`. Commands return those UI types (`-> CounterState`, `-> PollState`,
`-> WeatherState`, `-> SlowState`), and each view record's `ui` field names the type that owns the
message (`counter_bot.CounterState`, `counter_bot.PollState`,
`counter_bot.WeatherState`, `counter_bot.SlowState`).

### Running the example

Environment variables (`Config.from_env`):

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_PUBLIC_KEY` | yes | Application Public Key from the Discord Developer Portal, 64 hex characters (Ed25519) |
| `DISCORD_APPLICATION_ID` | yes | Application ID (snowflake) |
| `DISCORD_BOT_TOKEN` | for `sync` | Bot token, used by `sync` (`Authorization: Bot *** |`
| `DISCORD_GUILD_ID` | no | When set and non-empty, `sync` registers guild commands (instant) instead of global commands |
| `PORT` | no | Port for `discord_http.serve`, default `8080` (parsed as `u16`, 0..65535) |

`std.os.args()` arguments (handled by `CounterUi.run(port)` -> `discord_http.run`):

- `sync` (first argument): registers commands with `discord_http.sync(config, CounterUi.manifest(), scope)`
  and exits (`counter_bot: commands synced`).
- no argument: serves the interactions endpoint with `discord_http.serve(port)`.

`main()` reads the config with `Config.from_env()` and provides
`discord_http.Settings = discord_http.Settings.Fixed(config)` alongside `discord_http.Defaults`,
`CounterLive`, `CounterUi.App` and `CounterUi.Background`.

Steps:

```sh
# from the repository root
export DISCORD_PUBLIC_KEY=...           # 64 hex chars
export DISCORD_APPLICATION_ID=...
export DISCORD_BOT_TOKEN=...
# optional, for instant guild registration while developing:
export DISCORD_GUILD_ID=...
export PORT=8080

# 1. register the commands (calls Discord's REST API)
blood run counter_bot.main -- sync
# prints: counter_bot: commands synced

# 2. run the server (listens on 127.0.0.1:$PORT)
blood run counter_bot.main
# prints: counter_bot: listening on 127.0.0.1:8080
```

Or build and run the binary:

```sh
cd examples/counter
blood build -o ../../.scratch/counter_bot
cd ../..
./.scratch/counter_bot           # serve
./.scratch/counter_bot sync      # register
```

The binary reads the same environment variables and returns exit code `1` (with a
`counter_bot: ...` message on stderr) for a missing variable, an invalid public key, an
invalid `PORT`, a failed sync, or a server/route failure; `sync` success returns `0`.

Expose the local HTTP server to Discord over HTTPS with a tunnel, for example:

```sh
cloudflared tunnel --url http://localhost:8080
# copy the printed https://<something>.trycloudflare.com URL
```

Then in the Discord Developer Portal, open your application's General Information and set
**Interactions Endpoint URL** to `https://<tunnel-host>/` (the `/` is `Config.endpoint_path`'s
default; `CounterUi.App` mounts `POST /`). Discord immediately sends a signed PING
(`{"type":1}`) to verify the URL; the server answers `{"type":1}` with
`Content-Type: application/json` and Discord accepts the endpoint. For a named tunnel, run
`cloudflared tunnel run <name>` and use its configured hostname instead. There is no gateway
intent to configure — only the Interactions Endpoint URL and command registration are needed.

Once running, use `/counter start:3`, `/poll question:...`, `/weather city:...` and
`/slow url:...` in Discord. Discord requires the initial response within 3 seconds;
`/slow` avoids that by deferring (type 5) and editing the original message when the worker
finishes.

## Developing this repository

```sh
blood check
blood test
blood lint discord
blood lint examples/counter
blood lint examples/counter_workers
cd examples/counter && blood build -o ../../.scratch/counter_bot
cd examples/counter_workers && \
  BLOOD_WASM_LD=/home/kyza/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/gcc-ld/wasm-ld \
  blood build counter_workers.main --target wasm32-unknown-unknown --emit cdylib -o counter_workers.wasm
cd examples/counter_workers && node workers/test.mjs
```

`blood check` and `blood test` cover every workspace member (`discord` and `examples/*`).
`blood test -k counter` runs only the example's tests. The workspace root is `workspace.blood`;
the root `package.lock` pins the Blood `http` dependency and its transitive `schedule`, `tls`
and `tls.io` packages, plus the library's `toml` dependency.

## Library layout

| File | Responsibility |
|---|---|
| `discord/verify.blood` | `PublicKey`, Ed25519 verification of `timestamp ++ body`, PING check |
| `discord/models.blood` | `Interaction`, data structs, users/channels/roles/attachments, interactions type codes |
| `discord/context.blood` | `Context`, `Session` service, `Session.Live`, `Session.Jobs`, `discord_http.context()` |
| `discord/ui.blood` | `Ui` trait (`view(ctx, state)`, `update(ctx, state, input)`) and the `ui_view` / `ui_update` generic helpers |
| `discord/event.blood` | `Event` trait (`code`, `decode`) and `@derive(discord_http.Event)` deriver (including event field decoding) |
| `discord/view.blood` | Components V2 builder, `View`, serialization, validation |
| `discord/modal.blood` | `Modal` builder and modal-capable inputs |
| `discord/reply.blood` | Wire reply types, flags and `Reply` helpers |
| `discord/multipart.blood` | `FileUpload`, RFC 7578 multipart/form-data boundary and body encoder |
| `discord/update.blood` | `Update<S>` effects |
| `discord/config.blood` | `Config`, `Strings`, `Config.from_hex`, `Config.from_env`, `Config.from_toml`, `Config.from_json`, `Config.from_file`, `ConfigError`, `RawEvent` |
| `discord/settings.blood` | `Settings` service, `discord_http.config()`, `Settings.Fixed`, `Settings.Env`, `Settings.Toml`, `Settings.Json`, `Settings.File` |
| `discord/limits.blood` | Discord limit constants and `Violation` |
| `discord/record.blood` | `ViewRecord`, `DEFAULT_TTL_NS`, record JSON helpers |
| `discord/store.blood` | `Store` service, `Store.Memory`, `Store.Host` (preloaded KV + host writes), record load/save/delete helpers |
| `discord/host.blood` | `HostCalls` synchronous host seam (`now_ns`, `store_put`, `store_delete`, `rest_request`, `rest_request_auth`, `rest_request_files`, `background_submit`), `HostClock` (`std.sys.Clock` over `HostCalls`) |
| `discord/rest.blood` | `Rest` service, `Rest.Http`, `Rest.Host`, Discord webhook/channel URLs, multipart and bot-token message helpers |
| `discord/background.blood` | `Background` queue, `Background.Memory`, `BackgroundJob`, `BackgroundHandler`, background helpers |
| `discord/runtime.blood` | Request preamble, `EventInput` and event input builders, view/effect application (`apply_ui_update`), diff and responses |
| `discord/commands.blood` | `@derive(discord_http.Commands)` deriver and manifest generation |
| `discord/sync.blood` | `Scope` and `discord_http.sync` bulk overwrite |
| `discord/serve.blood` | `Defaults` bundle, `serve`, `serve_with`, `run`, `run_args`, `ServeOptions`, `SyncOptions`, background worker loop |
| `discord/testkit.blood` | Signed request headers, interaction payload builders, `test_config`, `response_json` |
