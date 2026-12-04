# Agent Composition

A recipe separates behavior into package-wide context and agent-specific
configuration. Use that separation to share one operating model across a team
of agents without making every agent identical.

## The Three Layers

| Layer             | Scope                                        | Use it for                                                                                   |
| ----------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `package.json#pi` | Entire Recipe package                        | Declaring agents, the executable extension closure, skills, prompts, and MCP servers         |
| `SYSTEM.md`       | Every root and delegated agent in the recipe | Shared mission, terminology, policies, and workflow rules                                    |
| `agents/*.yaml`   | One selected agent                           | Model, tools, selected skills, visible subagents, MCP policy, and role-specific instructions |

`SYSTEM.md` is the shared recipe instruction layer. A root agent and every
delegated subagent start from the same recipe-level content. Put instructions
there when they should remain true regardless of which agent is selected.

Each agent's `system_instructions` specializes that shared layer:

```yaml
system_instructions:
  mode: append
  content: |
    Review the evidence and return a release recommendation.
```

- `append` adds the agent-specific content after the shared recipe prompt.
- `replace` intentionally replaces the current prompt, including `SYSTEM.md`.

When a Recipe has no `SYSTEM.md`, Pi's normal base prompt is the starting
prompt. When `SYSTEM.md` exists, it becomes the recipe-wide starting prompt.
Recipes then applies the selected agent's `system_instructions` mode. On
`pi --recipe`, Recipes appends Pi's skills prompt after that composed prompt
when the agent has model-invocable skills and a `read` or `bash` tool. The
appended text is Pi's `formatSkillsForPrompt` output, wrapped in `<skills>`.

## Derive Agents With `from:`

Use `from:` to derive a named agent from another agent in the same recipe, or
from an agent a package ships (see
[Agents from a package](#agents-from-a-package)). This is useful for model
variants, constrained roles, and subagents that share most of a base
configuration.

```yaml
# agents/agent.yaml
name: agent
description: Main release coordinator
ai:
  model: <provider>/<model> # one Pi has credentials for: pi --list-models
  thinking_level: medium
tools: [read, bash]
skills: [release-policy]
subagents: [reviewer]
system_instructions:
  mode: append
  content: Coordinate the complete release decision.
```

```yaml
# agents/reviewer.yaml
name: reviewer
from: agent
ai:
  thinking_level: high
tools: [read]
subagents: []
system_instructions:
  mode: append
  content: Independently review the evidence. Do not make changes.
```

The derived agent inherits the base model name and selected skill, overrides
the thinking level and tool allowlist, clears its visible subagents, and uses
its own specialized instructions. Both agents still receive `SYSTEM.md`.

`from:` chains may contain multiple levels. A plain name must resolve to
another agent in the same recipe; `<package name>/<agent name>` names a package
agent. Missing bases and cycles, across packages too, are validation errors.
References resolve only against explicit agent `name` values; filenames never
become agent identities or aliases.

Inheritance and delegation are separate. `from: reviewer-base` inherits a
definition; it does not expose the derived agent for delegation. A root agent
must still name that agent in its `subagents` list.

### Agents from a package

A package lists agent files in its `package.json` `pi.agents`, the key a
Recipe uses, and a Recipe that lists the package in `dependencies` or
`peerDependencies` derives from one by its package name and agent name:

```yaml
name: reviewer
from: "@introspection-ai/recipe-code-review/code-reviewer"
ai: { model: openai/<model>, thinking_level: medium }
```

The package name is everything before the last `/`, since an agent name never
holds one; quote the value, as YAML reads a leading `@` as reserved. Only
`from:` reads a package agent. It is never an agent of the Recipe: no session
selects it and no `subagents` list delegates to it, so a Recipe that derives
from none is unchanged. Hosts read `pi.agents` as they read `pi.skills`: from
each direct dependency and peer Node resolves from the Recipe directory, only
when the package declares `pi.agents` (its `agents/` folder is not discovered),
with every path inside the package. A dev or transitive dependency is never
read.

The inheritance rules below apply unchanged. What the derived agent inherits
resolves in the Recipe, as if it had declared it: the `skills` a base selects
come from the Recipe and its dependency and peer `pi.skills`, and its
`subagents` name the Recipe's agents. A package agent's own `from: <name>`
names an agent of the same package, and `from: <package>/<agent>` another of
the Recipe's dependencies. A package agent need not name a model: the agent
deriving from it must then set `ai.model`, and the checker says so.

`recipes check` and the host refuse a `from:` naming a package that is not in
`dependencies` or `peerDependencies`, a package with no `pi.agents`, or an
agent the package does not declare. A declared package that is not installed
fails at run time; the checker warns, because a check without `node_modules`
cannot read it.

## Inheritance Rules

Omission means "inherit" for a derived agent. Declaring a field means
"override or merge" according to its type.

| Field                 | Derived-agent behavior                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `description`         | Child value replaces the base; omission inherits it                                                                 |
| `ai`                  | Merges by key when `model` is omitted; declaring `ai.model` starts a fresh AI configuration                         |
| `session`             | Merges by key; nested settings objects merge recursively                                                            |
| `tools`               | Child array replaces the inherited allowlist; `[]` clears it                                                        |
| `skills`              | Child array replaces the inherited selection; `[]` clears it                                                        |
| `phases`              | Child array replaces the inherited phases, the skills they list included; omission inherits them                    |
| `subagents`           | Child array replaces inherited visibility; `[]` clears it                                                           |
| `mcp`                 | Omission inherits; a declared block replaces the complete inherited policy                                          |
| `system_instructions` | Omission inherits; `append` composes after inherited instructions; `replace` replaces the complete inherited prompt |

Agent instruction blocks compose in inheritance order. A child's `append`
content follows its inherited agent instructions. A child's `replace` discards
both inherited agent instructions and the recipe or Pi base prompt. Put
package-wide invariants in `SYSTEM.md`; use `replace` only for an intentionally
standalone prompt.

Arrays never merge item by item. This makes capability boundaries reviewable:
a derived agent that declares `tools: [read]` receives only `read`, not the
base agent's other tools.

AI settings merge only while the child omits `ai.model`. Declaring
`ai.model` starts a fresh AI configuration, even when restating the same
identity, so
provider routing, headers, retries, cache policy, and transport tuning cannot
silently cross model boundaries.

For structured MCP configuration, the entire child block is an authorization
boundary. Restate every server and selector the child may use. `mcp: { servers:
{} }` clears inherited MCP access, and an omitted `mcp` block inherits it.
Each resolved root or child agent may select its own mode; each live session
receives only that selected agent's MCP policy.

## AI and Session Configuration

The `ai` block selects the model and carries request/provider configuration.
The `session` block controls portable Pi session behavior. Set only what a case
needs.

```yaml
ai:
  model: <provider>/<model> # one Pi has credentials for: pi --list-models
  thinking_level: medium
  options:
    temperature: 0.2
    max_tokens: 4096
    timeout_ms: 60000
  providers:
    anthropic:
      betas: [context-1m]
      context_management: {}
    openrouter:
      routing: # forwarded opaquely to OpenRouter
        order: [anthropic]
        only: [anthropic]
        allow_fallbacks: true
    vercel_ai_gateway:
      routing: # providerOptions.gateway on Vercel requests
        order: [anthropic, bedrock]
        only: [anthropic, bedrock]
session:
  cache:
    retention: short
  steering_mode: one-at-a-time
  follow_up_mode: one-at-a-time
  tool_execution: parallel
  retry:
    enabled: true
    max_retries: 2
```

`ai.options` accepts current and future portable Pi `streamSimple` request
options using snake_case; Recipes converts only the option names to Pi
camelCase. Provider-adapter-only options are not implied by this block. Its safe
outer envelope is validated, while explicit provider maps and nested payloads
remain opaque except for credential and runtime-binding controls. All AI
settings except the fully resolved model are optional and merge by key along a
`from:` chain until a child explicitly declares `ai.model`.

The former `model:` block remains readable for existing Recipes. New Recipes
should use `ai:`; mixing both blocks in one agent is a validation error.

`session` covers the managed runtime's portable model-independent policy:
steering and follow-up queues, tool execution, retry (including provider
retry), prompt-cache retention, compaction, and image handling. Pi settings for UI presentation, shell
and filesystem authority, package loading, persistence, networking, analytics,
telemetry, and model defaults remain host-owned or belong under `ai`.
Unlike transparent AI payloads, every nested `session` key, type, enum, and
numeric range is checked by the Recipe validator. Interactive tree navigation
and branch summaries are not part of the managed runtime contract.

## Resources and Capabilities

The manifest declares the package's executable closure and resource inventory;
the selected agent narrows model-visible capability:

- `package.json#pi.skills` declares physical skill resources. `agent.skills`
  selects the skill names Pi discovers for that agent.
- `package.json#pi.extensions` declares the executable closure resolved
  deterministically and loaded for every root and child session.
- `package.json#pi.mcp` defines the package's upper-bound MCP policy.
  `agent.mcp` narrows tool access per server.
- `agent.tools` is the exact allowlist for Pi built-ins and tools registered by
  the package extension closure.
- `agent.subagents` controls which other recipe agents are visible through the
  `agent` tool.
- Prompt templates declared by the package are recipe resources; they are not
  specialized through `from:`.

The `agent` delegation tool is not authored in `tools`. The host adds it to
any session whose effective agent has visible subagents, down to the
delegation depth bound described below.

`start` returns at once with one handle, the run id, which leads every reply
(`Started run <id> (explorer: <label>) [running]`); `status`, `message`,
`interrupt` and `close` take that id. A finished run's result is pushed to
its parent as an `<agent_run_completions>` notice, so the parent carries on or
ends its turn. For a short check whose answer it needs now, `start` with
`wait: true` returns the result in the same call, and `wait` blocks on a
run by id; an abort stops the wait, not the run. While it waits the call shows
only its header, and the run's progress stays in the agents widget. When it
ends, the call shows one line, `completed · 08:40 · ↑9.2k ↓745 · $0.012`, and
the run's output in its expanded view; the tool's result still carries the
output for the agent.

A run works in its parent's working directory unless `start` names a `cwd`,
absolute or relative to the parent's, such as a separate git worktree. Its
tools, memory index and artifact paths then resolve from that folder, and the
run's line names it (`run <id> (explorer: <label>) in <cwd>`), relative to the
parent's folder when inside it, else with `~` for the home folder.
It must be an existing directory, symlinks followed, or nothing starts. A
`cwd` reaches no further than the parent's own tools already do.

Skill and subagent selection controls prompt exposure and active capability,
not filesystem isolation. All agents run in the same Recipe package. Use
sandboxing and external authorization for security boundaries.

Subagent runs are not durable. A run lives in the host process, with a status snapshot at `<workspace>/.pi/agents/<runId>/status.json`; a later process in the same workspace reads a finished run's result from it, and shows a run that was still running as `interrupted`, readable but not controllable, never resumed. That holds on a durable host too: a `pi-durable` session keeps the agent's own conversation across restarts, not the runs its `agent` tool started.

A session runs at most 4 subagent runs at once; later starts are recorded and wait, shown as `queued`, until a run ends. The Pi extension takes another limit as `subagentConcurrency`, and an embedded host as `inProcessRunController.concurrency`. A queued run can be waited on, read or closed; closing it takes it out of the queue, and a message to it answers that it has not started yet.

The `agent` tool's `batch` action runs one subagent per row of a list; see
[Batches of subagents](agent-batch.md).

Every subagent also gets `send_message`, to tell another agent of the same
session something before it finishes, as Claude Code's teammates use
`SendMessage`. It takes `to`, `message` and an optional `deliver`: `to` is
`root`, the agent the user runs, or another run's name, which is its label, or
its id; `deliver` is `steer` (the default), for something the recipient should
act on soon, `followUp`, for a milestone that can wait until it finishes its
current work, or `status`, a one-line progress note shown on the sender's own
line in the agents widget, in place of its current command until another
command starts, that reaches no
agent and ignores `to`. A status may carry `usage` (`input`, `output`, `cost`),
the running total of work the sender ran elsewhere, such as cloud trials,
which every line that shows the run's usage counts into it (dropping `(sub)`
once it has a cost); each status replaces the last total. `usage` with another `deliver` is an error.
Two more kinds report the sender's own state. `blocked` is for a run that
cannot carry on, such as when a service it needs keeps failing: `message`
says why, it goes to `to` as a steer (`blocked: <reason>`), so a wait on the
run, or on a batch holding it, returns at once, and the run's line shows
`blocked: <reason>` while the call waits for a reply and returns it. The
parent resumes it with the `agent` tool's `message`, or closes it. `failed` is
for work that did not succeed though the run can still end its turn normally,
such as an eval that ran no trials: the run reports `reported failed:
<reason>` once it settles, a batch records its row failed, and `to` is ignored.
Labels are unique within a session while their run is open, so `start` refuses
a label already in use, and each subagent's system prompt names it: "Your
name is <label> (run <id>)". A message reaches a recipient that is waiting at once: an `agent` wait in progress returns it, whichever run it
waits on, and says the awaited run is still running; a child waiting for its
runs between turns takes it as its next turn. Otherwise a steer reaches the
recipient now, and a follow-up to a busy recipient is held until its next wait
ends or its turn does, so messages arrive in the order they were sent; a
message to an idle root starts a turn. A wait returns every held message, in
send order. A run that has finished takes no messages. The parent replies with the `agent`
tool's `message`. Messaging works in the Pi extension's sessions; a host that
embeds a root session through `createAgentSession` runs its subagents
without it.

## Root Agents and Subagents

An agent selected with `--agent` is a root agent. If its effective `subagents`
list is non-empty, Recipes enables the `agent` tool and exposes only those
named agents.

A delegated subagent resolves its own complete effective definition:

1. follow its `from:` chain;
2. apply its model, tools, skills, MCP, and instruction overrides;
3. start from the same recipe `SYSTEM.md` as the root agent; and
4. append or replace with its effective `system_instructions`.

Delegation is two levels deep. The root session is depth 0, the agents it
delegates to are depth 1, and the agents they delegate to are depth 2. A
depth-1 child whose effective `subagents` list is non-empty receives its own
`agent` tool exposing only those agents; a depth-2 child never does, whatever
its definition declares. The bound also stops recursive references
(`a -> b -> a`): the second `a` would be depth 3, so `b` has no `agent` tool.

```yaml
# agents/agent.yaml (root)
subagents: [background, explorer, dreamer]

# agents/background.yaml (depth 1: can fan out explorers)
subagents: [explorer]

# agents/explorer.yaml (depth 1 or 2: never delegates)
```

A delegating child reports its result only once its own work has settled.
When its turn ends while runs it started are still working, the child waits
for them, then gets one more turn carrying the results it has not already
read through the `agent` tool, and repeats until nothing it started is
running. Its output is the final assistant message after that. Interrupting
or closing a child interrupts or closes every run it started, and children at
every depth auto-resolve interactions rather than asking the user.

## A reviewer subagent

`@introspection-ai/recipe-code-review`, a companion of Recipes, ships a
`code-reviewer` agent and two skills for a coding agent that has its changes
reviewed: `code-review`, the reviewer's method, and `code-review-lead`, how
the agent that wrote the change briefs the reviewer and treats its reply. A
Recipe lists the package in `peerDependencies`, which the platform provides
beside Recipes, derives its reviewer from the agent, and selects the lead's
skill by name.

```json
{
  "peerDependencies": {
    "@introspection-ai/recipe-code-review": ">=0.1.0"
  }
}
```

```yaml
# agents/agent.yaml (the lead, which writes the change)
name: agent
ai:
  model: anthropic/<model>
tools: [read, bash, edit, write, grep, find, ls]
skills: [code-review-lead]
subagents: [reviewer]
```

```yaml
# agents/reviewer.yaml
name: reviewer
from: "@introspection-ai/recipe-code-review/code-reviewer"
ai: { model: openai/<model>, thinking_level: medium } # a different model family from the lead
skills: [code-review, acme-standards] # optional: add domain skills (replaces the base list, so keep code-review)
system_instructions: { mode: append, content: "Also run acme's scanner…" }
```

`code-reviewer` sets `thinking_level: medium`, the tools
`[read, bash, grep, find, ls]`, `skills: [code-review]`, `subagents: []` and
short instructions to review as the skill says. It sets no model: the reviewer
should run on a model family other than the lead's, which only the Recipe
knows, so the deriving agent must set `ai.model`. Declaring `ai.model` starts a
fresh AI configuration, so restate `thinking_level` with it. Without the
optional lines the reviewer keeps the base's `code-review` skill and
instructions; an `append` adds domain checks after them.

The reviewer has no `edit` or `write` tool, and the skill tells it to change
nothing: it checks the commit out in its own worktree, runs only the checks
that cover the changed paths, and replies with JSON (a `pass` or `fail`
verdict, the checks it ran, and each problem with its place and severity). A
model from another family reviews independently of the one that wrote the
change.

## Recommended Structure

- Put shared identity, policies, terminology, and workflow invariants in
  `SYSTEM.md`.
- Put role-specific duties and response contracts in the relevant agent's
  `system_instructions`.
- Put reusable detailed judgment in skills and select only the skills each
  agent needs.
- Use `from:` for real variants, not merely to avoid a few repeated lines.
- Declare narrow tool, MCP, and subagent lists at the point where a
  role's capability boundary changes.
- Run `introspection check` after changing inheritance, then prove each important
  root agent and delegated path in a fresh Pi session.
