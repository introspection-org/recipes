# AG-UI adapter

`@introspection-ai/recipes/ag-ui` serves an agent over the
[AG-UI](https://docs.ag-ui.com) HTTP protocol: a client posts one
`RunAgentInput` per turn and reads the run's events from the response. A stock
AG-UI client, such as `HttpAgent` from `@ag-ui/client`, connects with no code
specific to Recipes.

The adapter is a request handler, not a server. It takes a Fetch API `Request`
and returns a `Response`, so the host mounts it in whatever it already runs: a
Node HTTP server, a serverless function or an edge worker.

## Serve a Recipe session

```ts
import { resolveRecipe } from "@introspection-ai/recipes/recipe";
import { createAgentSession } from "@introspection-ai/recipes/session";
import {
  createSessionAgUiAgent,
  serveAgUi,
} from "@introspection-ai/recipes/ag-ui";

const recipe = resolveRecipe({ recipeDir });
const handle = await createAgentSession({
  recipe,
  agentName,
  cwd,
  credentials,
});
const agent = createSessionAgUiAgent(handle.session);

// Mount on any route that hands you a Request.
export const POST = (request: Request) => serveAgUi(agent, request);
```

A session holds one conversation, so the host decides which session a
`threadId` reaches before it calls `serveAgUi`. The adapter does not keep a
thread table.

## Components

A client talks to a route in your host. The route hands the request to the
wire layer, which drives one source, and the source drives whatever runs the
turn.

```mermaid
flowchart TB
  client["AG-UI client<br/>HttpAgent, CopilotKit, any stock client"]

  subgraph host["Host: a Node server, a Cloudflare Worker, a Vercel route"]
    route["HTTP route<br/>maps the thread to a session or conversation"]
    wire["serveAgUi<br/>wire layer"]
    subgraph source["Source: an AgUiAgent"]
      session["createSessionAgUiAgent"]
      durable["createDurableAgUiAgent"]
      custom["a source of your own"]
    end
  end

  subgraph runs["What runs the turn"]
    pi["Pi session<br/>createAgentSession(recipe)"]
    pidurable["pi-durable conversation"]
    other["anything else<br/>a remote agent, another harness"]
  end

  storage[("Durable storage<br/>SQLite file, Durable Object, Workflow World")]
  tools["Tools and MCP servers"]

  client -- "POST RunAgentInput" --> route
  route --> wire
  wire -- "SSE: AG-UI events" --> client
  wire -- "run(input, signal)" --> session
  wire -- "run(input, signal)" --> durable
  wire -- "run(input, signal)" --> custom
  session -- "prompt, subscribe" --> pi
  durable -- "submit, watch" --> pidurable
  custom --> other
  pidurable --> storage
  pi --> tools
  pidurable --> tools
```

## Two layers

| Layer  | Export                                                                     | What it owns                                                                                      |
| ------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Wire   | `serveAgUi(agent, request, options)`                                       | Reading the body, the event stream, the run's opening and closing events, heartbeats, disconnects |
| Source | `AgUiAgent`, built by `createSessionAgUiAgent` or `createDurableAgUiAgent` | Running the turn and reporting what happens in it                                                 |

The wire layer imports nothing from Pi. A source is any object with one method:

```ts
interface AgUiAgent {
  run(input: RunAgentInput, signal: AbortSignal): AsyncIterable<AGUIEvent>;
}
```

`createSessionAgUiAgent` is the source for a live Pi session. A host that runs
its agent another way, such as a durable harness that checkpoints each step or
a remote agent it proxies, implements `AgUiAgent` itself and keeps the same
wire layer. [`self-hosting/pi-durable`](../self-hosting/pi-durable/README.md)
hosts a durable agent this way on Node, Cloudflare and Vercel from one shared
module.

## Serve a durable conversation

`createDurableAgUiAgent` is the source for a `pi-durable` conversation. A
durable harness emits no agent events: everything a client needs is committed
state, read through a watch. The source reports what each view of the
conversation adds to the last as AG-UI events.

```ts
import {
  createDurableAgUiAgent,
  serveAgUi,
} from "@introspection-ai/recipes/ag-ui";

const conversation = await harness.root(context);
const agent = createDurableAgUiAgent(conversation, { context });

export const POST = (request: Request) => serveAgUi(agent, request);
```

It reads the conversation structurally, so this package takes no dependency on
`pi-durable`. What differs from a session:

- **The run outlives the connection.** A closed connection leaves the run
  going by default, since it is durable; pass `onDisconnect: "abort"` to stop
  it. A turn still queued is withdrawn on its own. One whose run has started
  can only be stopped by aborting the conversation, which also withdraws any
  turn queued behind it, so use `abort` where a thread has one client at a
  time.
- **The `runId` is the submission's request id.** A request retried with the
  same `runId` joins its run: it reads the run from its start while it is in
  flight, and the whole run once it has finished. It never starts a second.
- **The conversation holds its own history,** so only the caller's new user
  text is read.
- **Text arrives in batches,** as often as the harness commits a partial
  reply, not per token.
- **`beforeSubmit`** runs before the turn is submitted. A host that can be
  evicted arms its wake-up there.

## What the wire layer guarantees

- `RUN_STARTED` is the first event and is sent as the response opens, before
  the source yields anything. A client with a short first-event timeout is
  answered even when the agent is slow to start.
- The run ends with exactly one terminal event. A source that returns gets
  `RUN_FINISHED`; one that throws gets `RUN_ERROR` with the error's message,
  and its `code` when it throws `AgUiRunError`. Nothing is sent after either.
- A request that is not a run is refused before any stream starts: `405` for a
  method other than `POST`, `400` for a body that is not JSON, `422` for a body
  without a `threadId`, a `runId` or well-formed `messages`.

## Options

| Option         | Default | Meaning                                                                                                                                                                                     |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heartbeatMs`  | off     | Send a `CUSTOM` event named `heartbeat` at this interval. Turn it on where a proxy closes an idle response; leave it off where the platform keeps one open or bills for the time.           |
| `onDisconnect` | `abort` | `abort` stops the run when the client goes away, which is the only way a stock client can stop one. `detach` lets the run finish unobserved, for a host that delivers the result elsewhere. |

## How a run is read

A stock client resends its whole conversation on every run. `readAgUiTurn`
splits it at the last assistant message:

| Field         | Content                                                            |
| ------------- | ------------------------------------------------------------------ |
| `prompt`      | The user text after that message, multimodal parts reduced to text |
| `toolResults` | Tool messages after it: results for calls the caller ran itself    |
| `resume`      | The caller's answers to interrupts                                 |
| `history`     | Everything before it                                               |

The session source prompts the session with `prompt` and refuses a run it
cannot serve, each as a `RUN_ERROR` with a `code`:

| Code                  | When                                                                         |
| --------------------- | ---------------------------------------------------------------------------- |
| `busy`                | The session is already running a turn                                        |
| `empty_input`         | The run carries no new user message                                          |
| `unsupported_input`   | The run carries `resume` entries or tool results                             |
| `history_unsupported` | The session is empty, the caller sent earlier turns, and no loader was given |

### Hosts whose session does not outlive the request

A session that lives as long as the conversation never needs the caller's
history. A host that builds a fresh session per request does: pass
`loadHistory` and restore the conversation into the session before the turn
runs.

```ts
const agent = createSessionAgUiAgent(handle.session, {
  loadHistory: async (messages) => {
    // Your host's code: restore `messages` into the session.
  },
});
```

## Events

`AgUiRunTranslator` maps Pi session events to AG-UI events:

| Pi session event                          | AG-UI events                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| `message_update` with `text_delta`        | `TEXT_MESSAGE_START` (once), `TEXT_MESSAGE_CONTENT`                              |
| `message_update` with `thinking_delta`    | `REASONING_START`, `REASONING_MESSAGE_START` (once), `REASONING_MESSAGE_CONTENT` |
| `message_update` with `toolcall_*`        | `TOOL_CALL_START`, `TOOL_CALL_ARGS`, `TOOL_CALL_END`                             |
| `message_end`                             | Closes what is open; a message that never streamed is sent whole                 |
| `tool_execution_start` for an unseen call | `TOOL_CALL_START`, `TOOL_CALL_ARGS`, `TOOL_CALL_END` in one burst                |
| `tool_execution_update`                   | `ACTIVITY_SNAPSHOT` with `activityType: "tool_call_progress"`                    |
| `tool_execution_end`                      | `TOOL_CALL_RESULT`                                                               |
| `compaction_start`, `compaction_end`      | `ACTIVITY_SNAPSHOT` with `activityType: "compaction"`                            |

Message ids are `{runId}:{kind}:{ordinal}`, stable within a run. A tool call names
the text of the same model response as its `parentMessageId`, so a client
attaches the call to that message. A message or
tool call is closed before the next one opens. The run ends in `RUN_ERROR`
when its last model call failed, unless the caller aborted it.

## Not covered

- **Interrupts.** A tool that pauses the run for an answer is not surfaced as
  an AG-UI interrupt. Without a pause/resume host, the built-in
  `ask_user_question` tool tells the model to ask in its reply
  ([Interactions](interactions.md)).
- **Subagents on the durable source.** The durable source keeps the agent's
  own conversation, not the runs its `agent` tool starts; those end as
  `interrupted` when the process does
  ([Agent composition](agent-composition.md)).
- **Reattaching to a run.** The protocol's single request is the only handle on
  a run, so a client that loses the stream cannot ask for the rest.
- **Files and steering.** `RunAgentInput` has no field for either. A host that
  supports them reads its own keys from `forwardedProps`.
- **Binary event encoding.** Events are sent as JSON server-sent events only.
