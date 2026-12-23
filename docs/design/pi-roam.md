# Recipes in Pi Roam

**Status: proposed.** Nothing here is built. It was written from reading Pi's
source at
[`507fc3a`](https://github.com/earendil-works/pi/tree/507fc3a60a2d0f65be3bcb642adbd15883319252)
(Roam and Chord 1.11.0) and Recipes 0.77.0. Roam was not run. Claims that only
running it can settle are listed under [What to prove first](#what-to-prove-first).

## Summary

Build one Roam plugin, `@introspection-ai/pi-roam-recipes`, that brings two of
our Pi CLI features to Roam's browser UI:

1. **The phases bar**, as an item in the session's header.
2. **`ask_user_question`**, as a tool that waits for a form to be answered.

The plugin and the existing Pi extension share a small core with no UI, Node or
Pi imports. Recipes itself takes no dependency on Roam or Chord.

Loading a whole Recipe in Roam, and serving Roam sessions over AG-UI, are both
possible but separate. This document sets their direction and leaves their
design for later.

## Background

Roam is a browser app for Pi. One server runs per person, with a worker process
for each session. Three packages stack up:

| Package | Job                                                                                            |
| ------- | ---------------------------------------------------------------------------------------------- |
| Durable | Runs the agent. Every model turn and tool call is checkpointed, so a run survives a restart.   |
| Chord   | Connects the processes: live typed objects, plugin registries and hot reload. Knows no agents. |
| Roam    | The product: sessions, places, people, permissions and the UI, nearly all of it as plugins.    |

**Our Pi extension cannot load in Roam.** It registers against
`pi-coding-agent` (`pi.registerTool`, `ctx.ui.setStatus`, `ctx.ui.custom`), and
Roam does not use that package. A Roam plugin contributes to the server, worker
and page separately. What carries over is the logic, not the wiring.

## Goals

- Someone using our skills in Roam sees the same phase, steps and clock as in
  the terminal.
- An agent can ask one to four questions with described options, multi-select
  and free text. The answer reads the same to the model as it does in the CLI.
- A question survives a server restart and holds no process while it waits.
- The CLI's behavior does not change.

## Non-goals

- Running a Recipe's agents, tools or MCP servers in Roam (see
  [A Recipe kind](#a-recipe-kind)).
- Rebuilding what Roam already has: its file pane covers `show_artifact`, its
  subagents bar covers our subagent widget, and its `/` templates cover most of
  the first-run suggestion picker.
- Supporting Pi's CLI and Roam from one plugin entry point.

## Architecture

```mermaid
flowchart TB
  subgraph core["Shared core, in Recipes: no UI, Node or Pi imports"]
    steps["Steps: phases, position, clock"]
    questions["Questions: schema, result text"]
  end

  subgraph cli["Pi extension, today"]
    footer["Footer status"]
    dialog["Terminal dialog"]
  end

  subgraph plugin["Roam plugin, new"]
    worker["Worker: ask tool, step tracker"]
    server["Server: request type, phase settings"]
    page["Page: header item, question form"]
  end

  steps --> footer
  questions --> dialog
  steps --> worker
  questions --> worker
  questions --> page
  worker -- "raises a request" --> server
  server -- "answer wakes the call" --> worker
  worker -- "live step" --> page
  server -- "open request" --> page
```

### Shared core

| Today                      | Change                                                                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `src/skill-progress.ts`    | Move the pure parts (`stepSkills`, `advance`, `stepState`, `stepLine`, `elapsed`, `readsWhole`) to a new module. The Pi hooks stay. |
| `src/ask-user-question.ts` | Move the answer types, `stripOptionNumbering` and the result formatting to a new module. The terminal dialog stays.                 |
| `src/interaction-text.ts`  | None. It is already pure.                                                                                                           |

Both move behind one new export, `@introspection-ai/recipes/ui-core`, checked by
a test that bundles it for the browser. `src/review.ts` already works this way.

### Package

The plugin lives in `packages/pi-roam`, with `@earendil-works/pi-roam` as a peer.
It needs its own package because Roam requires Node 26.15.1 or later, while
Recipes supports Node 24. Its plugin name is `introspection.recipes`; Roam
reserves the `pi.` and `earendil.` prefixes.

## Phases bar

### Where the phases come from

In the CLI, the running agent's YAML declares `phases` and its ordered `skills`.
Roam has no such agent: it finds skills in folders and lists them in discovery
order, which says nothing about the order of the steps. So the steps must be
declared.

The plugin adds a **Phases** setting to a workspace, with the same shape as the
Recipe field:

```yaml
phases:
  - name: build
    skills: [build-brainstorm, build-draft, build-review]
  - name: improve
    skills: [improve-classify, improve-fix]
```

Every phase lists its skills here; a bare name, which matches by prefix, relies
on an ordered skill list Roam does not have. With no setting, the bar does not
show. A Recipe kind would later fill this in from the agent file.

### Following the step

The worker watches the conversation and applies the core's `advance` to each
skill the agent takes up. Roam has two ways to do that, and both must count:

- **The model reads `SKILL.md`** with `read` or `bash`, as in the CLI. The same
  rule applies: a partial read is not a step.
- **A person mentions the skill** with `@`. Roam puts the skill's text in the
  message, so no read happens. The input entry records the mention.

A script in code mode can also read a file. Those calls run the same tool hooks
as direct ones, so the tracker sees them.

### State and clock

The worker publishes one live object per session, in the `RecipeStep` shape that
`onRecipeStep` already reports: phase, steps with their state, helper, `paused`
and `worked_ms`. The page counts the seconds itself while `paused` is false, so
nothing is sent every second.

The clock pauses when no run is active, and while a call to one of our waiting
tools is parked. The position is rebuilt from the conversation after a worker
restart. **Worked time cannot be**, so the worker stores it whenever the clock
pauses. A crash loses at most the stretch in progress.

### Display

The header item shows `build ✓ brainstorm ▸ draft ○ review · 12:04`. When space
is short it keeps the phase, the current step and the clock, and opens the full
list when pressed. Roam's coding app shows header items after the gear; Roam's
plain session view does not show any yet.

We leave the agent count and usage to Roam's own subagent display.

### Plans and progress

Roam has no plan, to-do list or percentage of its own that we found. It offers
two things to build on:

- **Live run state.** Durable publishes the current run and each tool call,
  including `details` that a running tool can update. A long tool can report
  "12 of 40 files" there and draw it in its tool card. It belongs to one call,
  not to the whole task.
- **The header item.** It draws whatever our plugin publishes, so the phases bar
  can also carry a plan.

Pi's CLI has only example extensions, `todo` and `plan-mode`. `todo` keeps its
list in the tool's results, so it survives a resume.

Phases and a plan answer different questions. Phases are the method, fixed by
the skill author. A plan is this task's work, written by the agent. So we keep
them apart in the data and together on screen:

```text
build ✓ brainstorm ▸ draft ○ review · 3 of 7 · 12:04
```

The data is one optional field on `RecipeStep`, which existing hosts can ignore:

```ts
plan?: { items: { text: string; state: "done" | "current" | "todo" }[] };
```

The agent fills it with a new `update_plan` tool that sends the whole list each
time. The latest successful call is the current plan, read back from the
conversation, so there is nothing else to store. Pressing the bar shows the
items. We show a count and never a percentage or time left, because the items
differ in size. The logic goes in the shared core, so the CLI footer can show the
same count.

This is a follow-up to the phases bar, not part of its first version. Models
forget to update plans, so it needs trying on real tasks first.

## `ask_user_question`

### Why not Roam's own `ask`

Roam ships an `ask` tool, and it does a different job. It returns at once and
the answer arrives later as a message, so the agent keeps working.

|                        | Roam's `ask`                     | Ours                            |
| ---------------------- | -------------------------------- | ------------------------------- |
| The agent              | Keeps working                    | Waits                           |
| Questions per call     | 1                                | 1 to 4                          |
| Options                | 2 to 10 strings                  | 2 to 4, each with a description |
| Free text              | Only when no choices are offered | Always                          |
| Multi-select           | No                               | Yes                             |
| How the model calls it | From code mode                   | Directly                        |

Both stay available. Our tool's description says to use it when the work cannot
continue without the answer.

### One call, one result

**The answer is always the result of the call that asked.** What differs between
hosts is only how the wait is held, and the model never sees that:

| Host                                     | How it waits                                           | How the answer returns        |
| ---------------------------------------- | ------------------------------------------------------ | ----------------------------- |
| Our CLI                                  | The process holds the call open                        | The call's result             |
| Our pause/resume hosts                   | The run pauses on a placeholder result                 | The host rewrites that result |
| Claude Code, and its SDK callback        | The process holds the call open                        | The call's result             |
| Claude Code with `-p` and a `defer` hook | The process exits; `--resume` continues the call later | The call's result             |
| Roam, proposed                           | The call parks; no process is held                     | The call's result             |

So the wait is asynchronous for the host and blocking for the model. This is the
same model as Claude Code's
[deferred tool calls](https://code.claude.com/docs/en/hooks.md), and the
tool's input already mirrors `AskUserQuestion`. A skill written for one works in
the others.

We do not add a mode where the agent keeps working and the answer arrives later
as a message. Claude's documentation describes no such mode for its question
tool, and it would make the same tool mean two things. In Roam, an agent that
wants that uses Roam's `ask`.

Two details follow Claude more closely than our CLI does today:

- **A typed reply is an answer.** Claude's SDK lets a person dismiss the card and
  type a general reply, which the model reads as "The user responded: …". In
  Roam this matters more, because a chat message sent during a parked call waits
  until the call ends. The form therefore has its own reply box.
- **An optional time limit.** Claude Code can submit what is selected after a set
  time and tell the model the person may be away. We leave this out of the first
  version; parking already supports a deadline.

### Flow

```mermaid
sequenceDiagram
  participant M as Model
  participant W as Tool call (worker)
  participant S as Requests (server)
  participant P as Person (page)
  M->>W: ask_user_question(questions)
  W->>S: raise one request with every question
  W-->>W: park: no process held
  S->>P: form under the call, and in the Inbox
  P->>S: answers
  S->>W: wake the call with the result
  W->>M: "Scope: Small" and so on, one line per question
```

- **One request carries all the questions.** Roam identifies a raise by its tool
  call, so a second raise of the same type from the same call returns the first
  request again.
- **The request type** is raised by agents, answered by anyone who can take part
  in the session, and sends no separate message (`notice: false`). The first
  answer settles it.
- **The tool** is offered to the model directly, in the main conversation only.
  It is marked safe to rerun, and calls made beside it run one at a time, as in
  the CLI. It saves the request's id before it parks. When woken, it reads the
  result and returns.
- **Stop** withdraws the request through the tool's `cancel` hook, so no dead
  question is left in the Inbox.

### Outcomes

The text the model reads comes from the shared core.

| What happened                      | What the model reads                                                        |
| ---------------------------------- | --------------------------------------------------------------------------- |
| Answered                           | One line per question: `<header>: <answer>`                                 |
| Some questions skipped             | `<header>: (no answer)`, then the instruction to use its judgment for those |
| Declined                           | "User declined to answer. Proceed with your best judgment."                 |
| Typed a reply instead              | "The user responded: …", and the run continues                              |
| Expired, or closed by someone else | New text: nobody answered; don't assume an answer                           |
| Stop pressed                       | Nothing. The run ends.                                                      |

The typed reply replaces the CLI's Esc, which ends the turn and waits for a chat
message. Here the person has already typed it, so the run can go on. It is an
answer value of its own, because a decline carries no text back to the call. We
should bring the same reply box to the CLI, so both read alike.

Expiry gets new text because the existing "unavailable" text says nothing was
shown, which would be untrue. Requests last seven days by default in Roam, and
we keep that.

## HTTP, our server and AG-UI

Roam does have an opinion about HTTP: it owns the server. Chord's HTTP layer
does sign-in, origin checks, security headers and routing. The page talks to it
over a WebSocket carrying Chord's own protocol. We found no AG-UI support in
its source.

| Path             | Transport                                                                    | Used for                                        |
| ---------------- | ---------------------------------------------------------------------------- | ----------------------------------------------- |
| Page to server   | One WebSocket, binary messages in Chord's own codec, with JSON values inside | Method calls and live state                     |
| Server to worker | Process IPC, the same Chord messages                                         | The same, for objects a session's worker serves |
| HTTP routes      | Plain requests and responses                                                 | Uploads, downloads and sign-in                  |

Roam uses no server-sent events. The two models also differ. AG-UI sends a list
of events for one run. Chord sends the current value of an object, then compact
operations that change it: replace, set, delete, append text, truncate text,
splice, reorder. A client that reconnects gets the state again rather than the
events it missed. An AG-UI source turns those states back into events, which
`createDurableAgUiAgent` already does for Durable's view.

**Our extensions reach Chord through the Roam plugin, not beside it.** A Roam
plugin's live objects, requests and settings already travel over Chord. An
outside process could open the same WebSocket, but Roam has no way for it to
supply a tool, and every contract must match the running version. Teaching the Pi
CLI to speak Chord would give it no client to talk to. So the shared core stays
free of any protocol, with one thin adapter for each: Pi's UI, Roam, and AG-UI.

**So we add routes to Roam's server, rather than mount Roam in ours.** Our AG-UI
adapter is a request handler, not a server, which suits that. A plugin contributes routes under `/x/<plugin>/`, and each arrives with
the signed-in person already known. The two ways to combine them:

| Option                       | What it is                                                                         | Verdict                                    |
| ---------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------ |
| AG-UI route in a Roam plugin | An AG-UI client talks to a live Roam session                                       | Possible. Build it when a client needs it. |
| Our own host on Durable      | [`self-hosting/pi-durable`](../../self-hosting/pi-durable/README.md), with no Roam | Works today, but does not run a Recipe.    |

Roam is one server per person, with that person's machine behind it. It is a
workbench, not a way to host agents for customers, so AG-UI in Roam would be for
attaching another client to your own session.

Four things need work for an AG-UI route in Roam:

- **Request and response types.** `serveAgUi` takes a web `Request` and returns a
  streaming `Response`. Chord routes have their own types and no streaming kind.
  A `bytes` response of unknown size is read piece by piece, and that should
  carry server-sent events.
- **The source.** `createDurableAgUiAgent` expects a Durable conversation in the
  same process. In Roam that lives in the worker, and the server reaches it
  through `AgentConversation`, which offers the view, submit and abort, but no
  way to wait for one submission. A new source would read the end of the run from
  the view.
- **Browser clients on another site.** Chord refuses them by default. A client
  would run on the server side with a bearer token, or on the same origin.
- **Our waiting tools.** The AG-UI adapter does not surface interrupts yet, so a
  question would still have to be answered in Roam.

The phases bar needs none of this. An AG-UI host already gets the same data
through `onRecipeStep`.

## Later

### Reviews and `introspection_open`

`review_artifacts` is the same pattern with a different form: one request with
the list of artifacts and a decision for each. Roam has comments on documents
but no approve or request-changes step. `introspection_open` becomes a request
card with a link. It needs a design for the return trip, since the CLI uses a
loopback address on the user's own machine.

### A Recipe kind

`--recipe` is the largest gap. In Roam it would be a "Recipe" you add to a
workspace. Roam's extension points can carry most of a Recipe:

| Part of a Recipe     | Route into Roam                                                                                        | State                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| Skills               | Link their folders into the project's `.agents/skills`; no plugin needed                               | Supported by Roam's code; not run            |
| Skills, isolated     | The plugin lists the Recipe's skills in its own prompt section, and Roam's Skills setting is off there | Possible; loses `@` mentions of those skills |
| Agent prompt         | A prompt section from the plugin                                                                       | Possible                                     |
| Phases               | The Phases setting, filled in from the agent file                                                      | Possible                                     |
| Tools without a UI   | Collect the definitions they pass to `registerTool` and wrap each as a Roam tool                       | Plausible; needs a trial with one tool       |
| Tools that ask       | Rebuilt as requests, as this document does for questions                                               | Designed for `ask_user_question` only        |
| MCP servers          | Roam's own MCP support                                                                                 | Needs mapping from our configuration         |
| Subagents and models | Roam's own                                                                                             | Needs mapping; not looked at closely         |

Roam finds skills only in fixed folders: `.pi/skills` and `.agents/skills` in a
project, `~/.config/pi/skills` and `~/.agents/skills` for a person. It offers
plugins no way to add a folder and does not read skills from Pi packages. It
does follow links:

```bash
mkdir -p .agents/skills
ln -s /path/to/recipe/skills/build-draft .agents/skills/build-draft
```

Linked skills sit beside every other skill Roam finds, so this breaks the
Recipe isolation rule. It is good for trying a Recipe's skills, not for shipping
one. A skill that relies on one of our tools also needs that tool.

The Recipe's files must be on the machine the session works on, which may not be
the server's. The full kind needs its own design document.

### Ideas to bring back to the CLI and our platform

- Questions that wait without a process, and survive a restart.
- An inbox of open questions, with rules on who may answer.
- Withdrawing a question once it no longer matters.
- Tying an approval to the exact command the person saw.

## Delivery

Each step ships on its own.

1. **Prove the risky parts** with a throwaway plugin (next section).
2. **Split the shared core.** No behavior change; the current tests must pass
   untouched.
3. **Ship `ask_user_question`.**
4. **Ship the phases bar.**
5. **Try `update_plan`** on real tasks, in the CLI and Roam.
6. **Decide on reviews, the Recipe kind and AG-UI** from how the first two are
   used.

Questions come before phases because they are useful with no setup.

### What to prove first

| Claim                                                             | Evidence so far                                                                                                              | If it is wrong                                                |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| A tool can raise a request from `execute` and park on its answer  | Roam's approval example does this from a hook before a tool. Durable documents parking inside a tool. No example joins them. | Ask from a `beforeTool` hook on our own tool                  |
| A chat message sent while a question is open waits for the answer | Durable places steering messages after the current tool round                                                                | Decide what the page says when that happens                   |
| Mentions and skill reads give the same step as the CLI            | Both are recorded in the conversation                                                                                        | Follow reads only, and document the gap                       |
| An event stream can go through a Chord route                      | The code reads a body of unknown size piece by piece                                                                         | Use a separate port, or ask upstream for a streaming response |

### Tests

- **Core:** the existing step and question tests, run against the new module.
- **Parity:** one set of recorded conversations gives the same steps and result
  text in the CLI and the plugin.
- **Plugin:** Roam's test server with its scripted model. Cover answer, skip,
  decline, typed reply, expiry, Stop, and a server restart while a question is
  open.

## Risks

- **Roam calls itself experimental.** Its plugin API may change. The plugin stays
  thin, pins the Roam versions it was tested with, and releases separately.
- **Two question tools may confuse the model.** We compare which one it picks
  before release. If it picks badly, a workspace can switch Roam's `ask` off.
- **The session header is small.** Other plugins add to it too.

## Open questions

1. Is Roam a product surface we want to support, or an experiment? This decides
   whether we go past step 4.
2. Should the plugin be open and published on npm, like the rest of Recipes?
3. Should the Phases setting read a Recipe's agent file from the project when
   there is one, instead of being typed in?
4. Does anyone need AG-UI access to a Roam session?
