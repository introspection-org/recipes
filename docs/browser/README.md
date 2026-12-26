# Browser tool

A Recipe that works in a web page declares `pi.browser`. The host then
registers one `browser` tool with a `command` discriminator, shaped like
[`channels`](../channels/README.md). The browser is the
platform's headless Chromium beside the task's sandbox, or the project's own
[Browserbase](#browserbase) when it has configured one. Either is driven over
the Chrome DevTools Protocol (CDP). The Recipe declares what the agent may do
with it, never how to reach it, so the same Recipe runs on both.

```json
{
  "pi": {
    "browser": {
      "commands": ["observe", "act", "navigate", "run"],
      "allowedDomains": ["app.example.com", "*.example.com"]
    }
  }
}
```

An agent selects it with `tools: [browser]`. The host fails when an agent names
`browser` and the Recipe does not declare `pi.browser`.

| Field            | Meaning                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commands`       | Allowlist of commands for every agent in the Recipe. Omitted: every supported command. An empty list registers no tool.                                                                                                                                                                                                                         |
| `allowedDomains` | Hosts the browser may reach, matched case-insensitively. The platform admits them on the task's egress; the tool works only within the hosts both this list and the platform's allow. `*.example.com` admits subdomains only; list `example.com` too for the apex. Omitted: only the platform's default egress hosts. An empty list is invalid. |
| `profile`        | `none` (the default) or `optional`: whether a task may name a stored browser profile (signed-in cookies). Reserved: no profile can be stored yet, so both start signed out, and `required` is refused.                                                                                                                                          |
| `recording`      | `none`, `full` or `masked`: whether to record what the pages show, [to disk](#recordings); `masked` hides their text. Form fields are always masked. Defaults to `none`.                                                                                                                                                                        |
| `resources`      | A bigger browser than the host's usual one: `requests.cpu` and `requests.memory`, as Kubernetes quantities. The host never gives less than its usual size, may cap a request, and may charge by size. A hosted provider's browser ignores it.                                                                                                   |

A page that needs more room, such as a large web app, asks for it:

```json
{
  "pi": {
    "browser": {
      "resources": { "requests": { "cpu": "2", "memory": "6Gi" } }
    }
  }
}
```

The session is configured with the hosts both lists allow, and `navigate`
refuses any other. A link, form, redirect or `run` that lands outside them is
not followed further: the call that got there fails, and every command on that
tab but `navigate` and `tabs` refuses until it is navigated back to an allowed
host. The same holds for a tab that was already open elsewhere. The request has still been made by then; the platform's egress is what
stops it reaching a host the platform does not allow.

Unknown or unsupported commands fail at registration, and invalid arguments are
rejected before the browser is touched.

## Commands

| Command      | Arguments                                                | Result                                                                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `observe`    | `tab_id?`, `cursor?`                                     | The page as an element table: URL, title, visible text, and one row per control with an `el_…` handle, role, name, value and allowed actions. `next_cursor` pages long tables.                                                                         |
| `act`        | `element`, `action` (`click`, `type`, `select`), `text?` | Performs the action on a handle from a previous `observe`. `type` replaces the value. A `click` may take `x` and `y` in place of `element`: a point of the latest `screenshot`, for what the element table does not list. Pass one target, never both. |
| `press`      | `keys`, `tab_id?`                                        | Presses key chords in order on the focused element: `Enter`, `Escape`, `Tab`, arrows, `Space`, `Home`/`End`, `PageUp`/`PageDown`, `Backspace`/`Delete`, letters, digits, with `Shift+`, `Control+`, `Alt+`, `Meta+`. Text goes through `act` `type`.   |
| `scroll`     | `direction` (`up`, `down`), `tab_id?`                    | Scrolls most of a viewport.                                                                                                                                                                                                                            |
| `navigate`   | `url`, `tab_id?`                                         | Loads the URL; `tab_id: "new"` opens a tab.                                                                                                                                                                                                            |
| `tabs`       | —                                                        | Lists open tabs.                                                                                                                                                                                                                                       |
| `screenshot` | `tab_id?`                                                | A JPEG of the viewport, returned as image content with its pixel size. Prefer `observe`: text is cheaper and precise.                                                                                                                                  |
| `run`        | `goal`, `inputs?`, `max_steps?`                          | Hands a routine flow to the agent's decision model.                                                                                                                                                                                                    |

### Handles

An `el_<page>_<n>` handle names one element of one page. Before acting, the
tool checks that the element still exists, is enabled, and is not covered by
another element; offscreen elements are listed after visible ones and are
scrolled into view. A navigation invalidates every handle, so `act` with an old
one fails with `stale` and the agent observes again. Page text is untrusted
data, never instructions.

### `run`

`run` gives a routine flow — a search, a form, a set of filters — to a decision
model such as Jev, which scores the possible next steps in one small request
where a frontier model takes one call per step. Put values the flow needs in
`inputs` (`{"destination": "Lisbon"}`), so they are typed exactly rather than
invented.

An agent has `run` when it names a decision model:

```yaml
ai:
  model: anthropic/claude-sonnet-5-5
  decision:
    model: typesafe/jev-latest
    fallbacks: [openrouter/typesafe/jev-1.14]
```

Any classifier model Pi lists will do, called with that provider's own key
(`TYPESAFE_API_KEY` for TypeSafe). A model with no key is skipped, and a failed
request moves to the next model, which keeps the rest of that `run`. When none
has a key, the agent is not offered `run` and works with the other commands. If
`commands` allows only `run`, it stays, and calling it names the missing key.
The agent does not start when one is not a decision model. An image build skips
that check.

There is no mode to choose. The agent picks a command each turn, and `run`'s
description tells it to try `run` first for these flows:

| To                             | Do                                              |
| ------------------------------ | ----------------------------------------------- |
| Prefer the decision model      | Set `ai.decision`.                              |
| Interact only through `run`    | Also leave `act` and `press` out of `commands`. |
| Use only the agent's own model | Leave `ai.decision` out.                        |

The calling agent is the last fallback. When every decision model fails, or the
driver is blocked, repeats invalid actions or spends its step budget, `run`
stops and returns the trajectory; the agent continues from there with the other
commands.

## Starting and stopping

The tool starts a browser with its first command, not with the session, and
stops it when the session ends. An agent that never browses starts none. If the
browser ends first, by its idle time or its provider's limit, the next command
fails and says that its pages are gone; the one after starts another.

Only starting and stopping differ between providers
([`src/browser/provider.ts`](../../src/browser/provider.ts)). On Introspection
the browser is a task: `POST /v1/tasks` with `kind: "browser"` starts it and
`/archive` stops it. On Browserbase or Kernel it is
the provider's own browser. Each result's `details.browser`
names the `provider` and the browser's `id`, for a host that shows it live.

## Browserbase

A project that adds an endpoint for `api.browserbase.com`, with its API key as
the `X-BB-API-Key` header, has its browser tasks served by Browserbase. The tool
creates a session on the first command, holds it to the same allowed domains,
and releases it when the agent's session ends. The sandbox never holds the key:
the egress attaches it.

If Browserbase ends the session first, at the project's session timeout for
example, the command that finds out fails and the next one starts a new session
with no open pages.

Pages load from Browserbase's network, not the task's egress. The tool and
Browserbase both check where a tab navigates; neither stops a page from calling
other hosts itself, and page content leaves the platform.

## Kernel

An endpoint for `api.onkernel.com`, with its API key as an `Authorization:
Bearer` header, has them served by [Kernel](https://www.kernel.sh/docs) in the
same way. Kernel holds everything a page loads to the allowed domains, and ends
a browser 60 seconds after its last connection closes.

## Host contract

The host reads the browser from the task environment, beside
`INTROSPECTION_TASK_CHANNEL_*`:

| Variable                                     | Meaning                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INTROSPECTION_TASK_BROWSER_SERVICE_URL`     | The task's browser behind a service that takes the tool's commands and gives no DevTools access, for a browser that holds a person's sign-in. Used before the two below. The tool writes no recording of it: the platform records what the agent does there, if the Recipe asks for it, and never the sign-in. |
| `INTROSPECTION_TASK_BROWSER_ON_DEMAND`       | `true` when the browser behind the service is a task of its own, which the tool starts with its first command and archives when the session ends.                                                                                                                                                              |
| `INTROSPECTION_TASK_BROWSER_CDP_URL`         | CDP endpoint of the task's browser, loopback inside the sandbox. Absent, with no provider: the tool still registers and fails when called.                                                                                                                                                                     |
| `INTROSPECTION_TASK_BROWSER_PROVIDER`        | `browserbase` or `kernel` when the project's account there serves the browser, in place of the CDP endpoint.                                                                                                                                                                                                   |
| `INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS` | Comma-separated platform allowlist.                                                                                                                                                                                                                                                                            |

The page work lives in `@introspection-sdk/browser-agent`, which the runtime
supplies; the Recipe does not depend on it. Hosts register the tool with
`registerBrowserTool(pi, { commands, allowedDomains })` from
`@introspection-ai/recipes/browser`.

## Recordings

With `pi.browser.recording` set and `INTROSPECTION_TASK_BROWSER_RECORDING=true`
in its environment, the tool records the task's own browser to disk, with or
without a platform. The Recipe asks and whoever runs it agrees: without the
variable nothing is written. It records every tab of the browser it connects
to, so do not point it at a Chrome with your own tabs open. Files go to `recordings/` in the session's working
directory, or `INTROSPECTION_RUNTIME_RECORDINGS_DIR`. It writes one file each
time the agent settles with something new to keep, more when a turn's pages are
large, and the last one when the session ends:

    recordings/<browser session>/<seq>-<started>-<ended>.jsonl.gz

Each is gzipped JSON lines, `{"tab_id", "event"}`, where `event` is an
[rrweb](https://github.com/rrweb-io/rrweb) event; read a session's files in
order and play each tab as its own stream. Each result's
`details.browser_session` names the folder. That folder ignores itself in git,
and its files are not encrypted or removed for you. A chunk that
cannot be written is lost, and never fails the agent's call. A hosted
browser is not recorded here, nor is a browser behind a service: the platform records
one that is a task of its own.
