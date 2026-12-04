# Host API

The Recipes Host API turns Recipe source into a complete live Pi agent. It
defines the boundary between the portable agent and the system operating it.

## API layers

```text
resolveRecipe()     parse every agent in the portable package once
    │
    ▼
createAgentSession() select one agent and construct its Pi session
```

Every host resolves the Recipe once and passes that immutable graph to the
single session constructor:

```ts
import { resolveRecipe } from "@introspection-ai/recipes/recipe";
import { createAgentSession } from "@introspection-ai/recipes/session";

const recipe = resolveRecipe({ recipeDir });
const agent = recipe.selectAgent(agentName);
const credentials = await credentialsFor(agent.modelSpec);

const handle = await createAgentSession({
  recipe,
  agentName,
  cwd: workspaceDir,
  credentials,
});
```

This keeps inspection and construction on the same resolution results and
avoids reparsing the package for every root or child session.

`inspectRecipe(recipe)` projects the exact immutable graph used for execution;
it never reparses the package or reads host-local bindings. In addition to
provider, credential, MCP, and resource summaries,
it returns:

- effective model and prompt provenance;
- fields declared at each point in the `from:` chain;
- authored tools versus root and delegated-session tools;
- selected skills, visible subagents, and MCP policy;
- the ordered package extension and prompt closure.

## `createAgentSession`

`createAgentSession(options)` is the only session-construction API. It consumes
the exact `ResolvedRecipe` the host inspected, selects `agentName`, and uses
that same graph for every default in-process child session.

```ts
const handle = await createAgentSession({
  recipe,
  agentName,
  cwd: workspaceDir,
  credentials,
  modelOverride,
  mcpBindings,
  eventBus,
  customTools,
  extensionFactories,
  runController,
  agentToolOptions,
  settingsManager,
  sessionManager,
  additionalSkillPaths,
  materializedSkillPaths,
  memory: {
    indexPath: "/workspace/memories/MEMORY.md",
  },
  memoryOverride,
  transformSystemPrompt,
  clock: { timeZone: "America/Los_Angeles", locale: "en-US" },
  onDiagnostics,
  onEvent,
  onAgentRunEvent,
  otel: {
    tracer,
    meter,
    meta: { conversationId },
    runSpans: false,
    getParentContext: () => currentTurnContext,
  },
});
```

It:

- selects the agent from the supplied immutable Recipe;
- resolves model credentials fail-closed;
- materializes required MCP bindings fail-closed, and in `mcp.mode: tools`
  fails on a required server whose catalog was not discovered, except one
  declared `"discovery": "defer"` when the host passes `mcpDiscovery: "defer"`
  to prepare a session that does no work;
- loads the complete ordered Recipe extension closure, selected skills, and
  package prompts;
- offers only the Recipe's selected skills, the `documents` tool's skills, and
  any `additionalSkillPaths` the host passes; a skill an extension adds through
  `resources_discover` is not offered;
- registers the shared subagent tool;
- creates and binds the Pi `AgentSession`;
- returns one idempotent `dispose()` boundary.

The returned `RecipeSessionHandle` exposes:

- `session` — Pi prompt, steer, follow-up, abort, messages, and events;
- `agent` — the selected resolved portable definition;
- `agentRuns` — the subagent run controller;
- `dispose()` — child, session, instrumentation, and MCP cleanup.

Host injection is intentional. A managed host can supply durable session state,
cross-process subagent execution, inline endpoint bindings, platform
extensions, its own settings, an event bus, host tools, and a
gateway-decorated model without reimplementing Recipe semantics. The Recipe
continues to own model configuration and tool selection; host seams replace
transport and materialized resources, not the portable definition.

### The person's clock

`clock` sets the time zone (IANA) and locale (BCP 47) of the person the
session serves, and optionally `now`, which pins the clock in tests. Every
turn's prompt names the date in that zone, and the built-in `today` tool and
`calendar list`'s default range read the same clock, as do the default
in-process children. Omitted fields fall back to the host's time zone and
locale and the system clock; an unknown zone fails construction.

### GenAI spans file

When the session's `env` sets `PI_RECIPE_GENAI_SPANS_FILE`, the root session
writes its GenAI spans to that path exactly as the
[Pi extension](pi-extension.md#genai-spans) does, creating the parent
directory. Child sessions don't write it.

### Persistent memory context

Hosts can provide one durable memory index through `memory`. The index never
enters the system prompt, so the prompt stays the same for every owner. Each
conversation instead snapshots it once, saves the snapshot in the session, and
replays it as a `read` of the index right after the first user message: a
continued or restored conversation sends the bytes it started with, and its
cached prefix holds even after the agent rewrites the file. Compaction takes a
new snapshot, since it rewrites the history anyway. The snapshot is bounded to
200 lines and 25,000 UTF-8 bytes; a missing or empty index adds nothing. The
host owns the directory, persistence, and identity scope; Recipes assumes no
filesystem layout.

Memory is progressive: the index is the one file always loaded, so it stays
concise and links to focused files in its directory, which the agent reads with
its tools when the index or its instructions point there. Recipes adds no usage
or precedence instructions.

`memoryOverride` follows Pi's resource override pattern. It can replace, filter,
or disable the loaded index before it is snapshotted. The exported
`loadMemoryIndex` and `formatMemoryForPrompt` helpers let custom hosts use the
same primitives.
Recipe-specific memory behavior belongs in `SYSTEM.md` or agent
`system_instructions`, while the host binds the actual memory resource.

The default in-process subagent controller uses that same Recipe snapshot for
every child, so no session reparses the package or observes a different source
snapshot. A child whose agent declares subagents gets its own in-process
controller, inheriting the cwd, environment, credentials, memory, OTel options
and concurrency, down to `MAX_AGENT_RUN_DEPTH` (2). Injected controllers own
child selection and execution after the root session is constructed, including
whether their children delegate in turn.

A host whose own controller constructs children lets them delegate by passing
the run each one serves, then settling the child's own runs before reading its
answer:

```ts
import { createDelegatedRuns } from "@introspection-ai/recipes/agents";

const delegated = createDelegatedRuns();
const child = await createAgentSession({
  recipe,
  agentName: "background",
  cwd,
  agentRun: { id: runId, depth: 1 },
  agentToolOptions: delegated.agentToolOptions,
});
// Prompts, waits for the runs the child started, and prompts it again with
// their results until nothing is outstanding.
await delegated.run(child, prompt, (input) => child.session.prompt(input));
```

`delegated.interrupt(child)` ends the loop and interrupts the child's runs;
disposing the child shuts its controller down.

A run the `agent` tool starts with `model` or `thinking_level` reaches the
controller's `start` as `model` and `thinkingLevel`, already checked against
the agent's `ai.model` and `ai.allowed_models`, but only on a controller that
declares `supportsRunModel: true`. Without it, a `start` or `batch` call that
asks for either is refused with an error before `start` is called, since a
controller that ignored them would already be running the prompt, and its
tools, on the agent's own model. Calls without them work on any controller.

```ts
const runController: AgentRunController = {
  supportsRunModel: true,
  async start(input) {
    // input.model and input.thinkingLevel reach the child as runModel.
  },
  // list, get, wait, message, interrupt, close, shutdown
};
```

A controller that declares it passes them on as
`runModel: { model, thinkingLevel }`, which runs the child on that model and
thinking level, with its credential from `credentials`, and throws
`RecipeRunModelError` for a model the agent does not allow; it records them as
the run summary's `model` and `thinking_level`. A run whose summary does not
record them is still closed at once and the call fails, so no run silently
uses another model. The default in-process controller and the Pi extension's
declare it and do all of this themselves. See
[Choosing a run's model](agent-composition.md#choosing-a-runs-model).

`onEvent` observes the root Pi session. `onAgentRunEvent` observes each event
from the default in-process children, at every depth, as an `AgentRunEvent`
envelope containing the run id, parent id (`root` for the root's children, the
delegating run's id below that), agent identity, depth, and canonical Pi
event. Hosts can
merge the two streams without copying root events. An injected `runController`
owns its own observation contract and does not trigger this callback.

The Pi extension records those same envelopes as non-context custom entries,
all but the streaming `message_update` and `tool_execution_update` events, so
Pi's session and JSON event surfaces preserve child runs through their normal
event machinery. Embedded hosts receive the observer directly and do
not need Pi entry transport.

An injected `runController` is owned by the returned session handle.
`dispose()` calls the controller's `shutdown()` exactly once; controller
implementations use it to release all live child sessions and controller-level
resources. `close(id)` remains the lifecycle operation for one run.

Recipes are trusted application code, not untrusted data. A package can contain
TypeScript extensions that execute in the Pi process with that process's
filesystem, environment, and network authority. Hosts accepting third-party
Recipes must provide their own review, sandbox, and tenant-isolation boundary
before session construction.

In CLI mode, default MCP provisioning leases the supplied `env` object until
the handle is disposed and restores its prior MCP/PATH state afterward.
Concurrent CLI sessions must receive separate environment objects. Tools mode
uses an isolated session environment and does not expose its MCP runtime to
shell tools. A host that provisions MCP separately passes
`mcpProvisioning: "host"` to each session.

## Inspection

```ts
import { inspectRecipe } from "@introspection-ai/recipes/inspect";

const requirements = inspectRecipe(recipe);
```

Inspection derives agents, providers, expected credential variables, required
and optional MCP servers, and resource counts without creating a session.
Concrete binding files remain host state and are intentionally excluded.

## Pi prompt templates

Recipe prompt templates are ordinary Pi prompt templates. No Recipes-specific
invocation API is added:

```ts
const names = handle.session.promptTemplates.map((template) => template.name);
await handle.session.prompt("/review src/auth.ts");
```

Pi expands the slash command and its arguments through the standard
`AgentSession.prompt()` behavior.

## OpenTelemetry

Pass a tracer through `otel` to attach the JS SDK's OpenTelemetry GenAI
semantic-convention instrumentation to the session. Recipes derives default
agent identity from the resolved package and generates a conversation id when
the host does not provide one. The default in-process subagent controller
inherits that conversation id while each child derives its own Recipe agent
identity. Injected run controllers own their child-session instrumentation.

Recipes does not create or register an OTel provider, processor, exporter, or
global context manager. The host owns that pipeline and its content policy, so
the same session instrumentation works with any OTLP-compatible backend. A
host that needs structure-only traces can wrap its exporter with
`GenAiContentScrubbingExporter` from `@introspection-sdk/introspection-pi`.

In tools mode the `execute_tool` span of an MCP tool carries `mcp.server.id`
and `mcp.tool.name`, and `mcp.server.binding` when the host says where it bound
the server from:
`materializeMcpSession({ bindingOrigins: { crm: "live" } })`, with `live`
for a project endpoint, `recipe` for an eval task's committed binding to a fake
and `local` for an `introspection dev` local binding.

Hosts must flush and shut down their provider with the host lifecycle.

## Host conformance

```ts
import { hostConformanceCases } from "@introspection-ai/recipes/test-utils";

for (const testCase of hostConformanceCases(myHost)) {
  it(testCase.name, testCase.run);
}
```

Passing the suite means the host is using the same session construction
contract as Pi. Protocol behavior, persistence, tenancy, and
deployment remain host-specific and require their own tests.

## Deliberate non-features

The package does not provide:

- an HTTP server or wire protocol;
- a task database or task state machine;
- a scheduler or queue;
- sandbox or tenant isolation;
- a deployment CLI;
- provider-specific hosting integrations.

Those layers compose above `createAgentSession`.
