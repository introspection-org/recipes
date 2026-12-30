# Recipe Format

**Status:** Open format, version 1  
**Reference implementation:** `@introspection-ai/recipes`  
**Validator:** `introspection check`

The Recipe Format is a Git-native package contract for complete Pi agents. It
defines the agent-owned inputs that a compatible host must interpret the same
way. It does not define deployment infrastructure or a network protocol.

The key words **MUST**, **MUST NOT**, **SHOULD**, and **MAY** are normative.

## Compatibility scope

A conforming Recipe is **Pi-native and host-portable**:

- it MUST produce the same resolved agent configuration in compatible Pi hosts;
- it MUST NOT depend on an Introspection-managed runtime;
- it MAY declare host requirements that a particular host cannot satisfy;
- a host MUST fail closed when a required capability cannot be bound.

This format does not claim interoperability with non-Pi agent harnesses.

## Package root

A Recipe MUST be a directory containing `package.json`. At minimum, its
manifest contains a package name and a `pi` object:

```json
{
  "name": "acme-research",
  "pi": {}
}
```

A fuller package may declare distribution metadata and explicit resource
paths:

```json
{
  "name": "acme-research",
  "version": "1.0.0",
  "description": "Research an account and produce a sourced brief.",
  "pi": {
    "agents": ["agents/*.yaml"],
    "skills": ["skills/**/SKILL.md"],
    "extensions": ["extensions/*.ts"],
    "prompts": ["prompts/*.md"]
  }
}
```

`name` is the package identity. `version` is optional distribution metadata and
defaults to `0.0.0` when omitted. `description` is optional human-facing
metadata. When resource arrays are omitted, conventional `agents/`, `skills/`,
and `prompts/` directories are discovered when present. Executable extensions
and MCP servers are never discovered by convention and MUST be declared
explicitly.

Omission and an explicit empty array are different:

- an omitted `agents`, `skills`, or `prompts` key opts into its documented
  conventional directory;
- an explicit `[]` resolves no resources of that kind;
- every explicitly authored path or glob MUST match.

Resource paths:

- MUST be relative to the package root;
- MUST NOT resolve outside the package, including through symlinks;
- MAY be files, directories, or supported glob patterns;
- preserve declaration order, with matches inside each glob ordered
  lexically.

Unknown top-level `package.json` fields retain normal npm semantics. Unknown
Recipe fields inside supported `pi` structures are validation errors unless a
later format version explicitly defines them.

When a Recipe declares non-empty `dependencies` or `optionalDependencies`, it
SHOULD commit `pnpm-lock.yaml`; without one the check warns and each install
resolves the declared ranges afresh. A `packageManager` field, if present, MUST
be a complete `pnpm@<version>` descriptor; Corepack refuses a bare name, a
partial version, or another manager. A Recipe installs with pnpm, so
`package-lock.json`,
`npm-shrinkwrap.json` and `yarn.lock` are rejected: they pin nothing that is
read. An npm lockfile left in the tree MUST still carry the same package name
and version as `package.json`.

## Agents

`pi.agents` may declare YAML agent definitions explicitly. When omitted,
direct `.yaml` and `.yml` children of `agents/` are discovered. A resolved
Recipe MUST contain at least one agent.

```yaml
name: agent
description: Produce a sourced research brief.
ai:
  model: <provider>/<model> # one Pi has credentials for: pi --list-models
  thinking_level: high
  options:
    max_tokens: 4096
session:
  steering_mode: one-at-a-time
  follow_up_mode: one-at-a-time
  tool_execution: parallel
  max_concurrency: 8
tools: [read, bash]
skills: [research]
subagents: [reviewer]
system_instructions:
  mode: append
  content: Verify every material claim.
```

An agent MAY inherit from another named agent with `from`. Inheritance MUST be
acyclic. Child fields override inherited scalar fields; documented collection
fields use the merge or replacement behavior in
[Agent composition](agent-composition.md).

Every agent YAML MUST declare a package-unique lowercase kebab-case `name`.
This is its
stable identity for selection, subagent references, artifacts, and telemetry;
the filename has no semantic meaning.

Every fully resolved agent MUST also define `ai.model` as
`<provider>/<model_id>`. The model may be declared directly or inherited with
`from`. The legacy `model.name` form remains accepted for backwards
compatibility, but an agent MUST NOT declare both `ai` and `model`.

All remaining agent fields are optional. Omitted `tools`, `skills`, and
`subagents` resolve to empty lists. Omitted `ai.thinking_level` preserves the
provider or session default. Omitted agent instructions preserve `SYSTEM.md`
when present, or Pi's normal base prompt otherwise.

`ai.fallbacks` MAY list, in order, other `<provider>/<model_id>` models. They
apply when the agent runs as a subagent in a local Pi, never on a hosted
runtime or when the host passes its own credentials. The agent starts on its
`ai.model` when Pi has a credential for it, otherwise on the first fallback
that has one. When a request fails and Pi retries it (a rate limit, an
overloaded or failing provider, a timeout such as `ai.options.timeout_ms`),
the retry goes to the next model, and the agent stays on the model that last
answered. A model named under `openai` also runs as the same model under
`openai-codex` when Pi is logged in to ChatGPT and has no OpenAI key, whether
it is the `ai.model` or a fallback; that alias also applies only to subagents.

`ai.decision` MAY name the decision model behind the browser's `run`, with
`fallbacks` tried in order:

```yaml
ai:
  model: anthropic/claude-sonnet-5-5
  decision:
    model: typesafe/jev-latest
    fallbacks: [openrouter/typesafe/jev-1.14]
```

A decision model scores choices and cannot chat, so neither kind stands in for
the other. A child agent inherits it even when it sets its own `ai.model`. See
[Browser tool](browser/README.md#run).

`phases` MAY list, in order, the phases the agent moves through. An entry is
either a name, the prefix of its step skills (`build` for `build-draft`), or
`{ name, skills }`, naming its step skills whatever they are called. A skill
MUST NOT be listed under two phases, and a listed skill MUST be one of the
agent's `skills`. It changes only what Pi's footer shows: the phase of the
step skill last read, with the agent's other skills shown as helpers. See
[Where the agent is](pi-extension.md#where-the-agent-is).

`brand` MAY name the product Pi's footer shows while this agent runs, in place
of `⧈ Introspection`, for a Recipe shipped to people who know it by its own
name:

```yaml
name: agent
brand: Acme Travel
```

It MUST be a string that, trimmed, has 1 to 32 characters and no control
characters. It is shown as written, without Introspection's ⧈ mark, so it MAY
include its own glyph (`◆ Acme Travel`). A derived agent inherits it through
`from`. Like `phases`, it changes only the footer, never telemetry, artifacts
or the agent's identity.

Recipe-authored configuration uses `snake_case`. `ai.options` is normalized at
the Pi boundary to Pi's camelCase portable `streamSimple` request options, so
newly added portable Pi options do not require a Recipe schema release. It is
not an alias for every provider adapter's lower-level options. Nested option
values, `ai.providers.openrouter.routing`, and
`ai.providers.vercel_ai_gateway.routing` are opaque provider data and are not
renamed or field-allowlisted. Host-owned request controls are rejected,
including credentials and SDK clients; headers and hooks; fetch, environment,
abort signals, telemetry, and session identity; cloud project, location,
region, and profile selection; and Azure endpoint/deployment configuration.

The checker validates the provider envelope: OpenRouter and Vercel AI Gateway
`routing`, Anthropic `context_management`, `thinking` and `output_config`,
OpenAI `reasoning` and Google `thinking_config` must be objects, Anthropic
`betas` must be non-empty strings, and an agent may not set `thinking_level`
together with an effort or thinking level in one of those provider fields. Fields inside the routing and
context-management objects remain transparent provider payloads, except that
Vercel request-scoped `byok` credentials are host-owned and rejected. Vercel
routing is serialized as `providerOptions.gateway` only for the
`vercel-ai-gateway` provider.

The checker does not predict live provider compatibility inside those
transparent payloads. For example, OpenRouter's `require_parameters` policy
depends on the parameters emitted by the selected model adapter and the
capabilities of currently available endpoints. Recipes preserves the authored
value; endpoint compatibility must be verified against the provider.

`session` owns portable Pi session behavior. Queue modes accept `all` or
`one-at-a-time`; `tool_execution` accepts `parallel` or `sequential`.
`max_concurrency`, an integer from 1 to 32, is how many subagents the session
runs at once, however they were started; without it the limit is 4, and a limit
the host sets wins. The
`retry`, `compaction`, and `images` use the managed runtime's corresponding Pi
settings with snake_case keys. `compaction` accepts `enabled`,
`reserve_tokens`, `keep_recent_tokens`, `model_overrides` and `instructions`:

```yaml
session:
  compaction:
    reserve_tokens: 16384
    model_overrides:
      anthropic/claude-sonnet-4-5:
        reserve_tokens: 65536
    instructions: Keep every open decision and the files it touches.
```

`model_overrides` is keyed by Pi's exact, case-sensitive
`<provider>/<model_id>` and sets `reserve_tokens` or `keep_recent_tokens` for
that model. Each value falls back on its own: the model's override, then the
block's value, then Pi's default; `enabled` applies to every model.
`instructions` is a non-empty string passed as the custom instructions of every
compaction of the session, automatic or manual; a manual compaction's own
instructions follow it. Each session gets a session-local copy of the
host's effective settings, including overrides the host applied to the
settings manager it passes (Pi >=0.99; older Pi exposes only the file-backed
settings and drops those overrides when it reloads the manager), with the
agent's `session` values layered on top;
a key the agent omits keeps the host's value, then Pi's default. Host settings
are left unmodified, and subagents layer their own `session` over the same host
settings. Their nested keys, types, enums, and integer ranges are closed and
validated. Interactive tree navigation and
branch summaries, UI, shell, resource loading, persistence, networking,
analytics, telemetry, and model-default settings are
not portable session policy and remain host-owned or belong under `ai`.

`session.cache` is described in [Prompt cache](#prompt-cache), and
`session.context` in [Context](#context).

`tools` MUST NOT contain `agent`. The host materializes that session-generated
tool for a session whose effective `subagents` list is non-empty and whose
delegation depth allows it (see below).

The default agent is named `agent`. If no `agent` exists, a host MAY select the
only declared agent. When multiple agents exist without `agent`, the caller
MUST select one explicitly.

### Prompt cache

```yaml
session:
  cache:
    retention: long
    warming: off
  compaction:
    reserve_tokens: 750000
```

`cache.retention` is Pi's `cacheRetention` request option: `none` sends no
cache markers, `short` asks for the provider's default cache of about five
minutes, and `long` for about an hour where the model supports it, otherwise
the default. Omitted, Pi's default applies. A cache serves only a prefix that
has not changed, so content that changes every turn belongs after the history,
not in the system prompt; the [Current date](#current-date) rule keeps the
prompt the same all day for this reason.

`ai.options.cache_retention`, and `model.cache_retention` in the older
`model:` block, are deprecated spellings of `cache.retention`. Each still
applies and draws a warning. It is read as `session.cache.retention` before
inheritance, so a parent and a child may use either, and one agent MUST NOT
declare both.

`cache.warming` is Pi's `cacheWarming` setting: `off`, `streaming` or `idle`.
Pi refreshes the cache before it expires while a run streams (`streaming`) or
also between runs (`idle`), when a refresh is expected to cost less than the
rewrite it avoids; idle warming stops 30 minutes after the run's first request,
so it refreshes a `short` cache and never a `long` one. Each refresh is billed.

A large context is bounded by Pi's compaction, which runs at the end of a turn
or before a request once the context exceeds the model's window less
`compaction.reserve_tokens`. A Recipe that wants smaller cache rewrites after a
long pause sets `reserve_tokens` so that compaction starts at the context size
it is willing to rewrite.

| Code                                          | Severity | Rule                                                                                                            |
| --------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `agent.session.cache_invalid`                 | error    | `cache` is not an object; `agent.session.cache_key_unknown` reports a key other than `retention` and `warming`. |
| `agent.session.cache.retention_invalid`       | error    | `retention` is not `none`, `short` or `long`.                                                                   |
| `agent.session.cache.warming_invalid`         | error    | `warming` is not `off`, `streaming` or `idle`.                                                                  |
| `agent.session.cache.retention_conflict`      | error    | The agent declares `session.cache.retention` and `ai.options.cache_retention` (or `model.cache_retention`).     |
| `agent.ai.options.cache_retention_deprecated` | warning  | The agent declares `ai.options.cache_retention`; move it to `session.cache.retention`.                          |
| `agent.model.cache_retention_deprecated`      | warning  | The agent declares `model.cache_retention`; move it to `session.cache.retention`.                               |

### Context

```yaml
session:
  context:
    meter: true
    editing: tool # off, tool, transcript or files
```

`session.context` keeps what each turn re-sends small, before compaction is
needed. Every field is optional and off by default. It is applied by the
Recipe runtime's own hooks, in an embedded session and under `pi --recipe`
alike, and an agent's block replaces its parent's whole.

`editing` is how the model may edit its own context. With any mode but `off`,
an embedded session keeps compaction on only as a last resort: its Pi settings
default to `enabled: true`, `reserve_tokens: 16384` and
`keep_recent_tokens: 20000` (Pi 1.10's defaults, pinned so that a later Pi
default cannot summarize what the model manages), and any `session.compaction`
value the agent sets wins. `enabled: false` also turns off Pi's recovery from a
context overflow. Under `pi --recipe` the host's settings apply.

- `off` offers nothing.
- `tool` adds the session-generated `context` tool. `list` shows the context's
  size and every entry by id, role, size and a preview; `omit` drops entries
  and `replace` swaps them for a shorter text, from the next turn. An edited
  tool result keeps its call, and an edited reply keeps its tool calls, so the
  request stays valid. `tools` MUST NOT name `context` for this.
- `transcript` writes the conversation, before every request, to
  `.context/transcript.json` in the session's working directory as `{"items": [...]}` in Pi's message format,
  each item carrying the `id` of the session entry it came from. At the end of
  each turn the model's changes are saved as `context_edit` session entries,
  as `tool` saves them: an item left out is omitted, an item whose content
  changed is replaced, and a new item without an `id` replaces the first
  entry removed just before it, keeping that entry's role. An edit that would
  not make a valid request, or that reorders items or changes one that is not
  a user, assistant, tool result or custom message, is refused with a note
  and the context stays as it was.
- `files` writes, before every request, one plain-text file per entry to
  `.context/` in the session's working directory, named
  `NNNN-<role>[-<tool>].md`, where `NNNN` is the entry's place in the session,
  so a file keeps its name for the whole session and an omitted entry leaves a
  gap, with an `index.md` listing each file's size in
  characters (calls included), its calls and a preview. With `meter: true`, `index.md` starts
  with the meter's latest status line, and meter lines get no file of their
  own; changes to `index.md` are ignored. An assistant entry's file ends with one
  `[call <id>] <name> <arguments>` line per tool call. At the end of each turn
  the model's changes are saved as `context_edit` entries: a changed file
  replaces its entry's text and keeps its calls; an emptied or deleted file
  omits its entry, except that a tool result becomes `[omitted]` and an
  assistant entry keeps its calls. A call goes, with its result, when its
  `[call]` line is removed and its result file emptied. A new file the model
  adds is added to the context at the end of the turn as a note (a custom
  message starting `[note: <file name>]`) and removed; from the next request it
  is listed like any other entry. An empty new file is ignored.
  An `edit` or `write` to an entry file ends its result with a line saying
  the change applies from the next turn.

In every mode, an edit may shorten the newest assistant entry the model saw
but not remove it: an edit that would is dropped, with the tool results of
its calls, the model's other edits are saved, and a note says the latest step
was kept. A turn's new messages are told apart by the last assistant message,
so removing it would count earlier messages again.

`.context/` is rebuilt every turn and is not kept: it sits outside the outputs
folder, and a resumed session rewrites it from the session file. A subagent
runs in its parent's working directory, so its files go in a folder of its own,
`.context/<session>/`, named for its session; the parent's files are left alone.

The tools edit with: `transcript` needs `bash` in the agent's `tools`, and
`files` needs `bash`, or `edit` and `write`. Omitted `tools` (Pi's defaults,
or the parent's) are not checked.

`meter` adds one line to the conversation after each turn: the turn number,
the context size out of the model's window, the tokens and cost so far, and
the time elapsed. The system prompt says what the line is and, when editing is
on, to edit once the context passes about a tenth of the window with many turns
left, since each edit rewrites the cache from the entry edited on.

#### Offload

```yaml
session:
  context:
    offload:
      mode: auto # off, on or auto
      max_result_tokens: 2000
      keep_tokens: 250
      model_overrides:
        anthropic/claude-haiku-5-5:
          max_result_tokens: 1000
```

`offload` moves large tool results out of the context into files. `true` is
`mode: on` and `auto` is `mode: auto`, each with the defaults; `false` or no
`offload` is off.

- `on`: the result of any tool, MCP tools included, whose text Pi estimates
  above `max_result_tokens` (default 2000) is written whole to
  `.tool-outputs/<tool call id>.txt` in the outputs folder. The context keeps
  `keep_tokens` (default 250) of it, half from its start and half from its
  end, with one line between them naming the file and its size. Only text is
  offloaded; images and other parts stay as they are. Error results are
  offloaded too, since a failing command's output is often the largest. A call
  whose `path` is in the folder, such as reading a file back, is not
  offloaded again. A `bash` result Pi already cut to its tail is offloaded
  whatever its size, from the full output Pi saved, so the file holds every
  line, and Pi's temporary file is deleted.
- `auto` does the same with `max_result_tokens` defaulting to 8000, and the
  system prompt also tells the model to send output it expects to be large
  straight to that folder and read only what it needs.

`model_overrides`, keyed by Pi's exact `<provider>/<model_id>`, may set
`max_result_tokens` and `keep_tokens` for one model; each falls back to the
block's value, then the default. `keep_tokens` must be below
`max_result_tokens` wherever both apply.

The outputs folder is `outputs/` in the session's working directory, unless
the runtime names its outputs folder in `INTROSPECTION_RUNTIME_OUTPUTS_DIR`.
Use the folder the runtime persists, so a resumed agent still finds its files.

Files are swept. The runtime lists the files it wrote in
`.tool-outputs/.manifest.json`, by session, and after a compaction, after a
turn that saved context edits, and when a session starts or resumes, reads
the context as it will next be sent. A listed file whose path it does not
mention, in a message or a compaction summary, for two sweeps in a row is
deleted. A file the runtime did not write, such as one the model wrote there
itself, is never deleted, and a listed file already gone is dropped from the
list. Each sweep appends one JSON line to `.tool-outputs/.sweep.log`: its
time, the session, and the files kept, deleted and already gone.

Offloaded files are read back with `bash` or `read`, so the agent's `tools`
must select one of them when listed.

The system prompt tells the model what each enabled field does, after the
agent's own instructions (a `replace` prompt included), so those need not
describe it. Edits are recorded as Pi
`context_edit` entries; the session file keeps every original message.

| Code                                                      | Severity | Rule                                                                                                                                                               |
| --------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent.session.context_invalid`                           | error    | `context` is not an object; `agent.session.context_key_unknown` reports another key.                                                                               |
| `agent.session.context.editing_invalid`                   | error    | `editing` is not `off`, `tool`, `transcript` or `files`.                                                                                                           |
| `agent.session.context.tools_missing`                     | error    | `tools` lacks what `editing` edits with (`bash`, or for `files` `edit` and `write`), or `offload` reads with (`bash` or `read`).                                   |
| `agent.session.context.meter_invalid`                     | error    | `meter` is not a boolean.                                                                                                                                          |
| `agent.session.context.offload_invalid`                   | error    | `offload` is not a boolean, `on`, `off`, `auto` or a mapping; `agent.session.context.offload_key_unknown` reports an unknown key.                                  |
| `agent.session.context.offload.mode_invalid`              | error    | `mode` is not `off`, `on` or `auto`.                                                                                                                               |
| `agent.session.context.offload.max_result_tokens_invalid` | error    | `max_result_tokens` is not an integer >= 1; `keep_tokens_invalid` likewise, or `keep_tokens` is not below `max_result_tokens`.                                     |
| `agent.session.context.offload.model_overrides_invalid`   | error    | A key is not `<provider>/<model_id>`, or an entry does not set `max_result_tokens` or `keep_tokens` to integers >= 1 with `keep_tokens` below `max_result_tokens`. |

## First-party packages

Some tools come from packages we publish: **channel tools**
(`@introspection-ai/recipe-channel-<provider>`, such as Slack) and
**document tools** (`@introspection-ai/recipe-documents-<format>`, docx and
pdf). A Recipe turns one on with a `pi` declaration.

These are **companion packages**: Recipes installs them alongside itself, as
its `optionalDependencies`, so wherever Recipes is installed (Pi, a runtime
image, npm) they are there too.

- **Declare them as peers by default**, or omit them. The Recipe then uses the
  copy beside the running Recipes and never brings a second one.
- **Pin one only when needed**, by listing it in `dependencies` with an exact
  version. The Recipe's own copy then wins.
- **Any other package** the Recipe uses is a `dependency`, unless the platform
  running it provides that package, in which case it is a peer. `recipes check`
  warns about a peer a standard platform does not provide.

A package can also ship skills a Recipe uses; see
[Shipping skills in a package](#shipping-skills-in-a-package).
[Channel tools](channels/README.md) and [Document tools](documents/README.md) show full
examples, and how a loaded package is checked against the running Recipes.

### Channel tools

`pi.channels` declares official provider tools that the host may register for
the Recipe. The declaration does not contain a connector ID, workspace ID, or
credential. A host binds those values when it starts a task.

```json
{
  "pi": {
    "channels": [
      {
        "provider": "slack"
      }
    ]
  }
}
```

Each provider may appear once. The host derives the package name from the
provider. For example, `slack` resolves to
`@introspection-ai/recipe-channel-slack`. The package owns its tool catalog
and marks which tools are active by default.

The Slack package is a companion package (see above). The host imports it
only when the Recipe declares the provider. An agent lists each allowed tool by its full name, such as
`channels`, in its `tools` list. The host fails when the agent names a
tool that the connector does not register.

Chat providers share one connector shape. A channel connector registers the
provider-neutral `channels` tool with commands for supported operations. An
optional `commands` array on the connector restricts these operations for all
agents using it, for example `{"provider":"slack","commands":["read","reply"]}`.
Omitting it allows supported commands; an empty list exposes no channel tool.
`requireReply` is an optional boolean that defaults to `true` when channel tools
are enabled. Incoming turns then require a successful final `reply`, so an
enabled command allowlist must include `reply`. Set `requireReply: false` for
intentional silence, such as a read-only allowlist. See [Channel tools](channels/README.md).

### Document tools

`pi.documents` lists the document formats the `documents` tool opens, each as
`{"format": "<format>"}` served by the companion package
`@introspection-ai/recipe-documents-<format>`, with an optional `commands`
allowlist and `profile`. A profile is a skill with guidance for one
kind of work, such as `legal-redlining-en-US`, which the docx package ships.

```json
{
  "peerDependencies": {
    "@introspection-ai/recipe-documents-docx": ">=X.Y.Z",
    "@introspection-ai/recipe-documents-pdf": ">=X.Y.Z"
  },
  "pi": {
    "documents": [
      { "format": "docx", "profile": "legal-redlining-en-US" },
      { "format": "pdf" }
    ]
  }
}
```

See [Document tools](documents/README.md).

### Productivity tools

`pi.productivity` names one provider for the `mail`, `calendar` and `drive`
tools, as `{"provider": "<provider>"}` served by
`@introspection-ai/recipe-productivity-<provider>`, with an optional `tools`
object holding a command allowlist per tool. A second provider is refused.

```json
{
  "pi": {
    "productivity": [
      {
        "provider": "microsoft",
        "tools": { "mail": ["search", "read", "draft"] }
      }
    ]
  }
}
```

See [Productivity tools](productivity/README.md).

### Browser tool

`pi.browser` declares that the Recipe's agents may drive the task's browser
through one `browser` tool. It names no package: the platform supplies the
browser and the module that drives it. It carries no endpoint or credential;
the host binds the browser when it starts a task.

```json
{
  "pi": {
    "browser": {
      "commands": ["observe", "act", "navigate"],
      "allowedDomains": ["app.example.com"]
    }
  }
}
```

`commands` restricts the tool for every agent (omitted: all supported; empty:
no tool). `allowedDomains` narrows the browser to the hosts both it and the
platform allow; `*.example.com` admits subdomains only. `profile` is `none`
(default), `optional` or `required`. `recording` is `none` (default), `full` or
`masked`: whether the host may record what the pages show. `resources.requests`
(`cpu`, `memory`) asks for a bigger browser than the host's usual one. An agent lists
`browser` in its `tools`; the host fails when an agent names it and the Recipe
does not declare `pi.browser`. See [Browser tool](browser/README.md).

### Output files

An agent delivers a file by writing it to the
outputs folder (`INTROSPECTION_RUNTIME_OUTPUTS_DIR`, or else `outputs/` in the
session's working directory); a host that persists the folder stores
every file in it. `pi.outputs` declares how it stores them. An agent needs no
instructions about it.

```json
{
  "pi": {
    "outputs": {
      "rules": [
        { "match": "scratch/**", "ignore": true },
        { "match": "*.tar.zst", "encryption": false, "ttlSeconds": 604800 },
        { "agent": "reviewer", "match": "**/*.log", "ttlSeconds": 86400 }
      ]
    }
  }
}
```

The first rule that matches a file applies, and only that one. A file no rule
matches is stored the host's usual way.

| Field        | Meaning                                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `match`      | A glob over the path within the outputs folder; omitted, `**`. `*.md` matches only the top folder and `**/*.md` every folder. A wildcard never matches a name starting with a dot, so name such a file or folder itself. |
| `agent`      | Applies only when this agent runs the task; omitted, every agent. Files its subagents write count as the task's agent's.                                                                                                 |
| `ignore`     | `true` leaves the file in the workspace and never stores it, so a resumed task does not get it back. It takes no other setting. `false` stores it the usual way, to except it from a later rule.                         |
| `ttlSeconds` | The stored file is deleted this long after it is created, at most 30 days. A later version of the file does not extend it.                                                                                               |
| `encryption` | `false` stores the file without the host's per-file encryption. Use it only for files that hold nothing sensitive.                                                                                                       |
| `mimeType`   | Recorded in place of the type guessed from the file's name.                                                                                                                                                              |

`ttlSeconds` and `encryption` apply when a file is first stored. A host whose
Recipes library predates `pi.outputs` refuses the Recipe, as for any `pi` key
it does not know, so update the host first.

## Judges

A Recipe MAY include portable grading definitions as direct `.yaml` or
`.yml` children of `judges/`. Nested files are not judge sources. Every judge
YAML MUST declare a package-unique lowercase kebab-case `name`. As with agent
definitions, this is the stable authored identity and the filename has no
semantic meaning.

For backwards compatibility, parsers accept legacy `judge:` as a deprecated
alias and normalize it to `name`. A definition cannot declare both fields.

The authored schema, defaults, applicability gates, and model configuration are
defined in [Recipe judges](recipe-judges.md). The Recipe Format owns this
declarative evaluation contract; [Running judges](judges.md) covers execution,
and hosts own credentials, persistence, and result processing.

## Instructions, skills, prompts, and extensions

`SYSTEM.md`, when present, is package-wide instruction source. Agent
`system_instructions.mode` determines whether agent instructions append to or
replace the current prompt. `SYSTEM.md` or `replace` instructions take the
place of Pi's own prompt and of the project instructions Pi found; `append`
instructions follow Pi's prompt; with neither, Pi's prompt is unchanged.
Either way Pi still adds the sections its tools and extensions need: the
Recipe's skills, the model, the working directory, and codemode's
namespaces.

Skills follow the [Agent Skills](https://agentskills.io) directory convention
and are selected from the resources declared by `pi.skills` and by the
Recipe's dependencies (see [Shipping skills in a package](#shipping-skills-in-a-package)).
A skill is named by its `SKILL.md` frontmatter `name`, then by its containing
directory; a root-level unnamed `SKILL.md` uses the portable fallback name
`skill`.

In recipe mode the agent sees only the Recipe's skills: the ones its agent
selects from the Recipe and its dependency and peer packages, plus the
`documents` tool's core skill and profile, wherever the format package comes
from (a dependency, a peer, or the copy beside Recipes), and, with the `agent`
tool, its `review` skill. These arrive through
Recipes' own resolution, so Pi's `--no-skills` does not remove them. Skills
Pi discovers anywhere else (an installed Pi package, the user or project
skills folder, `--skill <path>`) never reach the prompt or a `/skill:`
command, under `pi --recipe` and the session API alike. To use a skill, add
it to the Recipe or a package it depends on.

Prompt templates are declared by `pi.prompts`. They retain Pi's normal SDK and
TUI behavior: hosts expose them through `AgentSession.promptTemplates`, and a
caller invokes one by prompting with its slash command and arguments.

### Prompt templates are suggestions

A Recipe's suggestions are the things a new user can ask it to do. They are
the prompt templates marked with `suggest` in their frontmatter; there is no
separate manifest field. Templates without the mark still work as
`/name` commands and are never suggested. Give each suggested template a
short `description` (ten words or fewer), because that is what people see:

```markdown
---
suggest: true
description: Redline a contract against our playbook
argument-hint: "[contract]"
---

Redline ${1:-the attached contract} against the playbook. Today is {{today}}.
```

`suggest` also says which agents offer the template:

- `suggest: true` offers it from every agent.
- `suggest: [reviewer]` offers it only from the agent named `reviewer`.
- `suggest: [agent, reviewer]` offers it from each agent listed.

A name is an agent's `name`, such as `agent` for the default agent. Agents are
always a list, even one: `suggest: reviewer` is not a mark.
`introspection check` warns (`prompts.suggest_agent_unknown`) when a name
matches none of the Recipe's agents. A host shows the suggestions of the
agent a session runs; when that agent offers none, it shows its own defaults.

- **In Pi.** A new session in the terminal (`pi --recipe <dir>`, or
  `introspection local`) with no messages asks once, "What would you like to
  do?", with up to four templates the session's agent offers (a random
  four, in file order, when it offers more) and a row to type your own
  request. When it offers none, it does not ask. Picking one sends it as the first message;
  a template whose `argument-hint` has a required `<argument>` is put in the
  editor instead, for you to finish. Typing sends what you typed, and Esc
  leaves the empty prompt. Set `PI_RECIPES_SUGGESTIONS_SEED` to pin which
  four show. The picker never appears on resume, outside the terminal UI,
  or when Pi starts with a message.
- **Starting with one.** Pi expands a template given as the initial message,
  so `pi --recipe <dir> "/redline nda.docx"` (or
  `introspection local -- "/redline nda.docx"`) starts with it expanded.
- **Placeholders.** Besides Pi's `$1` and `${1:-default}` arguments, a
  template may use `{{member.name}}`, `{{member.email}}`, `{{org.name}}` and
  `{{today}}` (an ISO date). A host fills the ones it knows and leaves the rest
  as written. Pi's picker fills `{{today}}`, and `{{member.name}}` from
  `git config user.name`; a template typed as `/name` is sent unfilled.
- **Other surfaces.** `listRecipeSuggestions(recipeDir)` returns the marked
  templates as `{ name, description, argumentHint?, text, placeholders, agents }[]`,
  where `agents` is `null` when every agent offers one;
  `listRecipeSuggestions(recipeDir, { agent })` returns only those `agent`
  offers. `fillSuggestion(text, values)` fills placeholders; both are
  exported from `@introspection-ai/recipes/suggestions`.
  `inspectRecipe` includes the same list as `suggestions`. A host that holds
  the Recipe's files rather than a directory, such as the control plane when
  it validates a version, reads the same list with `list_recipe_suggestions`
  from `introspection-recipe-check` (Rust or Python).
- **YAML 1.2.** Only `suggest: true` marks a template for every agent. As in
  Pi, `yes`, `on` and `"true"` are not booleans, so they don't count. Nor do
  `false`, a plain string, an empty list, or a list with anything but
  non-empty names.
- **Checks.** For a marked template, the checker warns when it has no
  `description` (`prompts.description_missing`), when the description is over
  ten words (`prompts.description_long`), or when it uses a placeholder outside
  the list above (`prompts.placeholder_unknown`). A `suggest` value that is
  neither a boolean nor a list of agent names is also a warning
  (`prompts.suggest_invalid`).

Recipe-owned Pi extensions are declared by `pi.extensions`. The deterministically
resolved set forms the package's executable trust boundary and loads for every
root and child session. Package membership means execution; agent YAML cannot
select or remove extensions.

An extension declaration may name a module or directory. A directory index
(`index.ts`, `index.tsx`, `index.js`, `index.jsx`, `index.mjs`, or `index.cjs`,
in that precedence order) owns the directory. Without an index, Recipes loads
its direct extension modules and the indexes of its immediate child
directories, both in lexical order. Discovery is intentionally shallow;
declare deeper modules explicitly.

Programmatic root and child sessions invoke the closure's factories for their
own Pi runtime. Interactive Pi keeps one extension runtime for the selected
Recipe launch and does not retry a partially failed closure without rebuilding
that runtime. Extension load failures stop the agent before a model call.
Recipe extensions MUST NOT override host or Pi built-in tool names; use a
distinct tool name when behavior differs. The one exception is
`ask_user_question` (see [Tools](#tools-subagents-and-capabilities)). Extension code retains its non-tool
behavior even when none of its tools appear in the selected agent's `tools`
allowlist.

The package extension closure is complete with respect to Recipe source, not
the surrounding host process. A host MAY supply extensions, settings, or other
runtime policy. Interactive Pi may already have trusted global or project
resources loaded; compatible hosts MUST keep those additions distinguishable
from Recipe-owned inputs. `tools` limits model-callable tools, not extension
hook execution.

## Shipping skills in a package

An npm package ships skills by declaring them in its own `package.json`, with
the same `pi.skills` key a Recipe uses:

```json
{
  "name": "@acme/contract-skills",
  "version": "1.2.0",
  "files": ["skills"],
  "pi": { "skills": ["skills"] }
}
```

A Recipe uses those skills by listing the package in `dependencies` (or in
`peerDependencies`, when the platform provides it) and selecting them by name
in an agent's `skills`, like its own:

```json
{
  "name": "contracts",
  "dependencies": { "@acme/contract-skills": "^1.2.0" },
  "pi": {}
}
```

```yaml
name: agent
skills: [review-nda]
```

The rules:

- Hosts read `pi.skills` from each direct `dependencies` and
  `peerDependencies` entry, found with Node's package resolution from the
  Recipe directory: in the Recipe's own `node_modules`, or in one above it,
  where an npm install hoists a dependency beside the Recipe and a platform
  image installs the peers it provides. One that is not installed is skipped.
  `devDependencies` and transitive dependencies are not read.
- Only an explicit `pi.skills` counts. A dependency's `skills/` folder is not
  discovered by convention, and a dependency without `pi.skills` contributes
  no skills.
- Paths are relative to the dependency package, MUST NOT resolve outside it
  (including through symlinks, compared by real path), and every explicit path
  MUST match. A violation is an error naming the package.
- Dependency skills join the Recipe's own skills. An agent's `skills` list
  selects among all of them; an agent gets no skill it does not list.
- A name an agent selects MUST resolve to exactly one `SKILL.md` across the
  Recipe and its dependencies. Two with the same name are an error naming
  both. Give each skill a unique frontmatter `name`.

These skills arrive with the install: the build installs the Recipe's
dependencies from its lockfile, and nothing is fetched at run time. A check
run without `node_modules` cannot see dependency skills, so a skill an agent
selects that is not in the Recipe is a warning there rather than an error.

Document profiles use a different path. A Recipe that reviews redlines, say,
selects a profile in `pi.documents`, from a pinned docx package or the host
default (see [First-party packages](#first-party-packages)); the `documents`
tool delivers the core `documents` skill and that profile itself, for agents
that list the tool.

## Tools, subagents, and capabilities

`tools` is an allowlist. A host MUST expose no undeclared Pi or extension tool
through this field.

Besides Pi's own tools (`read`, `bash`, `edit`, `write`, `grep`, `find`,
`ls`), Recipes provides these built-in tools, available only to an agent that
lists them in `tools`:

| Tool                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask_user_question`  | Asks the user one to four multiple-choice questions and waits for the answers; the user can always type their own answer. Works in Pi's terminal, on pause/resume hosts and headless. See [Interactions](interactions.md#the-built-in-ask_user_question-tool).                                                                                                                                                                                 |
| `show_artifact`      | Shows a markdown file the agent wrote (a brief, test cases, a report) in a panel on the right of Pi's terminal, and adds `/recipe view`; Esc closes it. Elsewhere it returns the file's path as text. See [Pi extension](pi-extension.md#artifact-panel).                                                                                                                                                                                      |
| `review_artifacts`   | Asks the user to review several markdown files the agent wrote, one decision per file (approve, or request changes saying what to change). In Pi's terminal each file shows in the artifact panel; other hosts render their own review. See [Pi extension](pi-extension.md#reviewing-several-files).                                                                                                                                           |
| `introspection_open` | Asks the person to open an Introspection page (install GitHub or Slack, add a connector, connect their own account, set up sign-in, connect a Runtime's MCP server, look at a Runtime, task or Introspection issue) and, with `wait: true`, pauses until they are done. In Pi's terminal it runs the Introspection CLI's loopback; pause/resume hosts render a card. See [Interactions](interactions.md#the-built-in-introspection_open-tool). |
| `today`              | Returns the current date, weekday and time, with the time zone and its UTC offset: the person's, or, with `time_zone`, another zone's. It reads the session's clock (see [Current date](#current-date)).                                                                                                                                                                                                                                       |

```yaml
tools: [read, bash, ask_user_question, show_artifact]
```

If a Recipe extension registers its own `ask_user_question` or `today`, the
host keeps the Recipe's tool and does not register the built-in one. This exception to
the rule below lets a Recipe migrate from its own question tool without a
coordinated release; new Recipes list the built-in tool instead.

`subagents` names agents the selected agent may invoke. A host MUST expose only
those resolved definitions through the shared `agent` tool. How child work is
scheduled or isolated belongs to the host.

Delegation is two levels deep. A delegated child (depth 1) whose effective
`subagents` list is non-empty receives its own `agent` tool; a child of a
child (depth 2) MUST NOT receive one, which also bounds recursive references
such as `a -> b -> a`. A delegating child's run completes only after the runs
it started have settled and it has processed their results, and interrupting
or closing a run interrupts or closes the runs beneath it.

The `pi.mcp` package block declares capability servers and package-level tool
policy. Agent `mcp` blocks narrow those declarations. Credentials and concrete
endpoint bindings MUST NOT be required in distributable Recipe source. A host
MUST reject an unbound required server before the session begins. A host
preparing a session that does no work MAY start it without the discovered
catalog of a required server declared `"discovery": "defer"`.

See [MCP configuration](mcp-configuration.md) for the complete authored and
binding grammar.

`tools` takes two forms. A list names the tools the agent may call, each
declared to the model; `tools: []` is an agent with none. A mapping adds
how they reach the model, with the selectors an [`mcp` server
entry](mcp-configuration.md) takes and the same `mode`:

```yaml
tools: [read, bash, issues, mail]

tools:
  mode: codemode # tools (default) | codemode | cli
  include: [read, bash, issues, mail]
  eager: [issues]
```

| Key       | Takes                        | Meaning                                                                               |
| --------- | ---------------------------- | ------------------------------------------------------------------------------------- |
| `include` | names, or `"*"`              | The tools the agent may call: the list form is exactly this.                          |
| `exclude` | names                        | Removed after `include`.                                                              |
| `defer`   | first-party names, or `"*"`  | In `tools` mode, hidden from the model until Pi's `tool_search` loads them.           |
| `eager`   | first-party names, or `"*"`  | Exceptions to `defer`; in `codemode`, also declared to the model.                     |
| `mode`    | `tools`, `codemode` or `cli` | How the first-party tools reach the model. Built-ins and a Recipe's own are declared. |

`include: ["*"]` selects Pi's tools, the Recipes built-ins above, and the
first-party tools the Recipe declares in `package.json#pi`: `issues` with
`pi.issues`, `mail`, `calendar` and `drive` with `pi.productivity` (only the
ones its `tools` names, when it names any), and `web_search` with `pi.search`.
A Recipe's own extension and connector tools are never in `*`; name them. A
tool `*` selects that the host does not offer is left out rather than refused.

`mode`, `defer` and `eager` govern only the first-party tools (`issues`,
`mail`, `calendar`, `drive`, `web_search`):

- `tools` declares each one, except those `defer` holds back for tool search.
- `codemode` keeps each one to codemode scripts (`tools.issues({...})`): it is
  named in the `codemode` tool's description and not declared, so its schema
  costs nothing until a script reads it with `describeTool()`. The agent gets
  the `codemode` tool whenever `tools` or `mcp` asks for codemode, and the
  mode needs Pi 1.3 or newer.
- `cli` keeps them undeclared and serves them to a `tools` command in each
  `bash` call's shell: `tools list`, `tools search "words"`,
  `tools call issues.search --json '{"query":"checkout"}'` (or `--json -` to
  read the object from stdin) and `tools run` for a script
  (`tools.issues.search({...})`), where a call returns the tool's structured
  result, or its text when it has none. Each call is a nested call of that bash
  call, so hooks, spans and `behind` apply as to any other. The agent selects
  `bash`. The command reaches first-party tools only; a Recipe's MCP servers
  stay on the `mcp` command. The SDK session host serves it; the `pi`
  extension host does not yet.

The rules are an `mcp` server's: `defer` is invalid in `codemode` and `cli`,
`eager` in `cli`, and every `defer` or `eager` name must be one `include`
selects. A child agent that declares `tools` replaces its parent's whole
block, mode included, as one that declares `mcp` does.

### Date and time

A Recipe's prompt carries no date. An agent that needs the date or the time
lists `today`, which reads the session's clock in the person's time zone (the
host's when the host does not give one) and can name another zone's time. The
productivity tools' `calendar list` reads its default range, today and
tomorrow, in the same zone.

## Host responsibilities

The Recipe Format owns:

- package and agent interpretation;
- instruction composition;
- model and tool selection;
- skill and prompt selection plus the package extension closure;
- subagent visibility;
- capability policy;

The host owns:

- credentials and secret resolution;
- workspaces and filesystem isolation;
- task and process lifecycle, including when an idle session ends;
- persistence and recovery, including the cache retention clock, where a
  prepared compaction is stored, and how a session is restored;
- scheduling and concurrency enforcement;
- network protocols and user authentication;
- telemetry export policy;
- deployment.

Those host concerns MUST NOT become mandatory Recipe source fields.

## Runtime requirements

A Recipe MAY bring Python. Its requirements are fail-closed: a host MUST
satisfy them before the first model call or reject the Recipe with an
actionable diagnostic.

**A `pyproject.toml` and `uv.lock` at the Recipe root are the Recipe's Python
project.** They list only the Recipe's own libraries. A Recipe without them
has no project of its own. A root `pyproject.toml` without a `uv.lock` is an
error: run `uv lock` and commit the lock. `pi.runtime.python` is optional and
holds overrides for that project only:

```json
{
  "pi": {
    "runtime": {
      "python": {
        "version": ">=3.12,<3.15",
        "imports": ["pandas", "openpyxl"]
      }
    }
  }
}
```

Declaring it without a root `pyproject.toml` is an error
(`runtime.python_project_missing`); a Recipe that uses only first-party
packages' Python declares none. `version` is passed to uv as the interpreter
request. `imports` are optional
boot preflights, each a dotted Python module name (`docx`, `paper_docx.api`);
hosts import them with `PYTHONHOME` removed. Hosts MUST install with frozen
resolution and MUST NOT install into system Python or resolve an unlocked
dependency graph. A Recipe's `pi.runtime.python` takes no `project` or
`lockfile`: either is an error (`runtime.python_project_removed`), and hosts
refuse to prepare the Recipe. Move `pyproject.toml` and `uv.lock` to the Recipe
root and remove both keys.

`pi.runtime.python` is the only runtime key; any other key under `pi.runtime`
is rejected. PDF and Word work goes through the `documents` tool (`pi.documents`
with the `pdf` or `docx` format), not shell utilities. A Recipe that only uses
the `documents` tool needs no `pi.runtime.python` and no Python project; the
host prepares the shared environment for the Word and PDF formats (below).

### Package declarations

A package the Recipe depends on MAY declare `pi.runtime.python` in its own
`package.json`, with `project` naming its Python project directory (relative
to the package; `lockfile`, if given, is that project's `uv.lock`). Hosts read
it from each direct `dependencies` or `peerDependencies` entry, found with
Node's package resolution from the Recipe directory (the Recipe's own
`node_modules`, or one above it when the platform provides a peer or an npm
install hoists a dependency); `devDependencies` and transitive dependencies are
not read, and a declared dependency that is not installed is skipped. A
package declaring it MUST ship the project's `pyproject.toml` and `uv.lock`:
when its `package.json` lists `files`, both must be covered.

Each environment is separate:

- **The Recipe's own project is the shell environment.** Hosts activate it
  for the agent's shell tools: `VIRTUAL_ENV` and `UV_PROJECT_ENVIRONMENT`
  name it, its `bin` (`Scripts` on Windows) comes first on `PATH`, and
  `PYTHONHOME` is removed. It holds only what the Recipe's `pyproject.toml`
  lists: a script that imports `docx` lists `paper-docx` there.
- **First-party packages share one environment**, Recipes' own
  `python/shared` project, locked once in Recipes (today paper-docx for the
  Word format, pypdfium2 and pillow for PDF). Hosts prepare it when the Recipe
  uses a package it serves, through `pi.documents`, `pi.channels` or by
  listing the package in `dependencies` or `peerDependencies` (installed or
  not), and pass its interpreter to each of them (a documents format receives
  it as `createAdapter({ env, cwd, python })`). **A Recipe with no Python of
  its own gets it as its shell environment**, so a script the agent runs with
  `python3` can `import docx` with no Python files in the Recipe.
- **For package authors:** a first-party `@introspection-ai/*` package that
  needs Python adds its libraries to Recipes' `python/shared` project, joins
  the one list of packages Recipes serves from it (`SHARED_PYTHON_PACKAGES`),
  and declares no `pi.runtime.python`; a `pi.runtime.python` such a package
  declared in an older release is not read. A third-party package declares
  its own `pi.runtime.python` and gets its own environment.
- **Every other package's declaration gets a separate environment**,
  installed with `--no-editable` from the package's own lock and never
  activated or put on `PATH`. The host hands the package its interpreter.

A package extension asks for a package's interpreter with
`packagePython(name)` on its session context, by the package's name (a
shared-environment package's is the shared environment's); it is `undefined` when
that package declares no `pi.runtime.python` or is not a direct dependency.
`@introspection-ai/recipes/python` runs a script with it:
`pythonExecutable({ python, env, override })` picks the interpreter
(`env[override]`, then `python`, then `VIRTUAL_ENV`, then `python3`), and
`runPythonJson(script, request, { python, env, cwd, signal, timeoutMs })`
runs `python -I <script>` with the request as JSON on stdin and resolves its
stdout parsed as JSON (default timeout 300 s, 64 MB output):

```ts
import { getRecipeSessionContext } from "@introspection-ai/recipes/extensions";
import {
  pythonExecutable,
  runPythonJson,
} from "@introspection-ai/recipes/python";

export default function tables(pi) {
  const python = pythonExecutable({
    python: getRecipeSessionContext(pi).packagePython("@acme/recipe-tables"),
    override: "ACME_TABLES_PYTHON",
  });
  // ... later, in a tool:
  // await runPythonJson(helperScript, { path }, { python, cwd: ctx.cwd });
}
```

### Preparing environments

`prepareRecipePython(recipeDir, options)` from
`@introspection-ai/recipes/recipe` finds every declaration and prepares it:

- `mode: "check"` runs `uv sync --frozen --no-dev --check --offline`, then
  `uv python find` with the environment active, and the import preflight. The
  second step catches an environment whose interpreter no longer satisfies the
  declared version or `requires-python`, which uv's check passes. It writes
  nothing and uses no network.
- `mode: "sync"` checks first and installs only a missing or outdated
  environment, with `uv sync --frozen --no-dev --compile-bytecode`. A current
  environment is never recompiled.
- uv runs with `--no-python-downloads` unless `allowPythonDownloads` is set.

By default environments live in a shared cache,
`~/.introspection/python/<hash>`, keyed by the environment kind (the Recipe's,
shared or package), platform and architecture, the `uv.lock` and
`pyproject.toml` contents, and the declared `version`. Without a declared
`version` it also keys on what uv would pick the interpreter from:
`UV_PYTHON`, every `.python-version` or `.python-versions` file from the
project directory up to the filesystem root, and uv's global pin. The
shared and package environments also key on the package's directory and
version; a Recipe project that is itself a package (it has `[build-system]`,
so it installs editable) keys on its directory. `environmentRoot` (or
`PI_RECIPES_PYTHON_ROOT`) fixes the location instead: the Recipe's
environment is `<root>/python`, the shared environment
`<root>/python-shared` and each package's `<root>/python-packages/<name>`,
so a host baking environments into a Recipe image passes `<recipe>/.pi`.
Concurrent preparations of one environment are serialised by a lock file
beside it. uv never creates a `.venv` in the Recipe: the host names the
environment.

The shared project ships in the Recipes package (`python/shared`), found
from the installed `@introspection-ai/recipes` that Node resolves above the
running module. A host that bundles Recipes into a directory with no such
`node_modules` above it sets `PI_RECIPES_PACKAGE_DIR` to the installed
package's directory; the first-party skills Recipes ships resolve the same way.

Each prepared environment reports its directory and interpreter, plus the
activation for the shell environment (`kind: "shared"` when it is the
shared environment). Failures are named errors:
`RecipePythonUvMissingError` (uv not installed), `RecipePythonVersionError`
(no interpreter satisfies the version), `RecipePythonOutdatedError` (check
mode found an environment missing or not matching its lock) and
`RecipePythonImportError`.

**Hosts fail closed.** Pi's extension prepares in sync mode with interpreter
downloads allowed when it loads a Recipe, tells the user when a first build
downloads packages, and refuses to start the session if any environment fails.
The session API (`createAgentSession`) only checks: it never installs, so the
host prepares the environments before it creates sessions, and an unprepared
one fails construction.

Recipe packages are trusted application code. In particular, authored
TypeScript extensions execute inside the Pi process with its authority. A host
that accepts third-party Recipes MUST review or isolate them before execution;
the format and Host API are not a sandbox boundary.

## Evaluations

A Recipe's evaluations live under `evals/` by default, with its fakes at the
Recipe root:

```text
evals/
  cases/<id>.md        one case file per case: the owner's words and approval
  cases/inputs/        optional: synthetic inputs only
  vitest/              vitest-evals suites; each *.eval.jsonl row names its case
  harbor/<id>/         one Harbor task per folder; the folder name is the case id
  lib/                 code shared by several tasks or suites
  sources/             pinned generators of derived eval data
fakes/<server>/        MCP fakes and their scenarios, also used for local testing
```

`pi.evals` is optional and overrides those locations. Absent, hosts and tools
discover `evals/vitest` and `evals/harbor` when they exist.

```json
{
  "pi": {
    "evals": {
      "suites": [
        { "type": "harbor", "path": "evals/harbor" },
        { "type": "vitest", "path": "evals/vitest" }
      ],
      "lib": "evals/lib",
      "sources": "evals/sources",
      "fakes": "fakes",
      "cases": "evals/cases"
    }
  }
}
```

`suites[].type` is `harbor` or `vitest`; several suites of one type may exist,
and no two share a path. Every path is Recipe-relative, uses `/`, and stays
inside the package. Unknown keys are errors. `fakes` defaults to `fakes` at the
Recipe root; a Recipe that keeps its fakes under `evals/fakes` names that path
(`"fakes": "evals/fakes"`). `cases` is newer than the other keys, and an older
`recipe-check` rejects it as unknown, so declare it only for a path other than
`evals/cases`.

### Cases

A case is one situation in the owner's words, in its case file
`evals/cases/<id>.md`. An implementation is how one runner executes a case: a
Vitest row or a Harbor task. Implementations point to their case, never the
other way round, so a case file never names a path.

A case file is YAML front matter, then a body. The front matter:

| Field                                       | Meaning                                                                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                                        | The file name without `.md`. Unique across the Recipe and never reused. Any name safe as a file name.                                                                                                              |
| `title`                                     | One line in the owner's words.                                                                                                                                                                                     |
| `check`                                     | `code` (a verifier), `person` (the owner or a reviewer) or `later` (left for a later improvement pass). Only `code` cases get an implementation.                                                                   |
| `inputs`                                    | A list of `{ name, sha256, location }`: each input by its hash and where it came from. The case file never holds an input; the implementation carries the copy it runs on, such as a Harbor task's `environment/`. |
| `sources`                                   | What the agent must reach for this case, such as `[documents]`.                                                                                                                                                    |
| `approved_by`, `approved_at`, `approved_in` | Who approved the case, when, and in which message. All empty means a draft.                                                                                                                                        |
| `approved_hash`                             | Optional: `sha256:<hex>` of the body when the case was approved, written by `introspection eval approve <id>`. An edited body no longer matches, so the case is unapproved until the owner approves it again.      |
| `conversation`                              | Optional: `{ id, task_id, turn }` of the real conversation the case came from, `task_id` only when it ran as a platform task. Provenance only: a run never fetches it.                                             |
| `issue`                                     | Optional: the UUID of the issue recording the hypothesis the case tests.                                                                                                                                           |

Unknown keys are allowed: the other fields and the body are for people. By
convention the body has the sections Situation, A good result and A bad
result, and optionally Verification. `evals/cases/inputs/` holds only
synthetic inputs; real inputs stay where `location` says.

`approved_hash` covers the body, not the front matter, so editing a
front-matter field (the approval fields included) keeps the approval. It is
`sha256:` followed by the lowercase hexadecimal SHA-256 of the UTF-8 body,
computed as follows:

1. The body is everything after the line that closes the front matter.
2. Each CRLF becomes LF.
3. Trailing whitespace is removed from every line.
4. Trailing whitespace at the end of the body is removed.

Line endings and stray trailing spaces therefore never unapprove a case. The
`introspection-recipe-check` crate exports this algorithm as
`spec::case_approval_hash(body: &str) -> String`, with `spec::eval_case_body`
to take the body out of a case file. A case with all three approval fields
and no `approved_hash` stays approved: cases approved before the hash existed
keep their approval.

```markdown
---
id: C3
title: Refund for a late delivery
check: code
sources: [orders]
approved_by: owner@example.com
approved_at: 2026-11-04
approved_in: msg_01
---

## Situation

...
```

A case has zero or one implementation, on one runner: zero for
`check: person`, `check: later` and drafts, and one Vitest row or one Harbor
task for a `code` case, never both. A case that must run against a deployed
version or a pushed commit needs a Harbor implementation. Case ids are unique across the
Recipe, not per suite.

- **Vitest.** Each `.eval.jsonl` row names its case with `"case": "<id>"`.
  Rows with a `case` are at `schema_version: 3`, and version 3 requires
  `case`. A row at `schema_version: 2` may carry `case` too, for helpers that
  only read version 2. A row built inline in an `.eval.ts` must still carry
  `case`; the runner checks it there.
- **Harbor.** A task names its case with `case = "<id>"` in the `[metadata]`
  table of its `task.toml`. Without it, the task's folder name is the case id,
  so a task folder named after its case needs no key. The same table declares
  the scoring contract version the verifier writes, `contract = <n>`; absent
  means 1.

### Scoring

Both runners produce the same two objects for a case, whatever language the
verifier is written in:

- **Scores** (`reward.json`): a flat object of finite numbers from 0 to 1,
  booleans rejected. `reward` is the case's score; every other key is one
  dimension. With no `reward`, tooling derives the plain mean of the
  dimensions. A plain `reward.txt` counts as `{"reward": n}`. Counts and other
  numbers that are not scores stay in the verifier's own artifacts.
- **Reasons** (`reward-details.json`, optional): one entry per key of the
  scores, each with `score` and a `criteria[]` of `name`, `value`, `reasoning`
  and, for a criterion that did not apply, `optional: true` with an `error`.
  It is read tolerantly; without it a case just has no reasoning.

A Harbor verifier writes both files to `/logs/verifier/`; a Vitest test hands
the same objects over in its test metadata. A malformed score object makes the
case incomplete, never a score of 0, and a criterion that did not apply has no
score. The contract has an integer version, starting at 1, that changes only
on a breaking change.

### Packaging and checks

Nothing eval-only reaches a running agent: every suite, `lib`, `sources`,
`fakes` and `cases` path MUST be excluded by `.recipeignore` (an `evals/` line
and a `fakes/` line do it), and in a Harbor trial only a task's `environment/`
reaches the agent. Hosts accept `pi.evals` without reading it; it is for
evaluation tooling and `recipe-check`.

`recipe-check` warns about eval paths missing from `.recipeignore` for every
Recipe. It checks the rest of the layout only for a Recipe that declares
`pi.evals`; an empty `{}` adopts those checks with the default paths. Those
checks are Harbor task folders without `task.toml`, eval files outside the
eval paths, the links between cases and implementations, and the judges eval
code names. A broken link between a case and its implementation, or a broken
case file, is an error and fails the check; the rest are warnings:

| Code                           | Severity | Rule                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi.evals_case_unknown`        | error    | A Vitest row or Harbor task names a case with no case file.                                                                                                                                                                                                                                                                                                                             |
| `pi.evals_case_duplicate`      | error    | A case has more than one implementation, on one runner or across both: two rows, two tasks, or a row and a task. Keep one and delete the other.                                                                                                                                                                                                                                         |
| `pi.evals_case_unapproved`     | warning  | A case with an implementation has an empty approval field, or a body that no longer matches its `approved_hash`; `introspection eval approve <id>` approves it again. It stays a warning: a draft case is how one is proposed, and the owner approves it in review.                                                                                                                     |
| `pi.evals_case_row_missing_id` | error    | A `.eval.jsonl` row has no `case`.                                                                                                                                                                                                                                                                                                                                                      |
| `pi.evals_case_invalid`        | error    | A case file has no readable front matter, an `id` other than its file name, an `issue` that is not a UUID, or an `approved_hash` that is not `sha256:` and 64 hexadecimal digits.                                                                                                                                                                                                       |
| `pi.evals_judge_unknown`       | warning  | A string-literal `recipeJudge("<name>")` in a Vitest suite or the eval `lib`, or `judge_reward("<name>")` in a Harbor task's Python, names an online judge with no definition of that `name` in `judges/`; a `recipeJudge` YAML path, read from the Recipe root, that names a missing file warns too. Names built at run time or passed in a variable are not seen. It stays a warning. |

## Conformance

There are two conformance layers:

1. A Recipe checker validates authored Recipe source without executing it.
2. `@introspection-ai/recipes/test-utils` verifies that a host constructs and
   disposes Recipe sessions with the required semantics.

Pi also runs the same validator automatically whenever it launches with
`--recipe`. Other hosts SHOULD run both layers in CI.

## Evolution

The format follows additive evolution while version 1 is active:

- new optional fields MAY be added;
- existing field meaning MUST NOT change incompatibly;
- required fields MUST NOT be added without a new major format version;
- hosts MUST ignore only extension points explicitly documented as open.

The implementation package follows SemVer independently. Package version and
format version are not the same thing.
