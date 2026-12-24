# Recipes in Pi Roam

**Status: alpha, in `@introspection-ai/recipes`.** The plugin is in
[`src/roam/plugin/`](../../src/roam/plugin/README.md). It ran against Roam 1.11.0 and Recipes 0.77.0:
automated tests with a scripted model, and runs of our Operator with a real one.
Statements about Roam's internals come from Pi's source at
[`507fc3a`](https://github.com/earendil-works/pi/tree/507fc3a60a2d0f65be3bcb642adbd15883319252).

## Summary

**Goal: Roam is a first-party place to run a Recipe, alongside our Pi CLI
extension.** You add a Recipe to a project in Roam's browser app, and its agent runs
there with:

- its instructions, its own skills and no others, and its tools;
- its subagents, in Roam's own list, with their time, tokens and cost;
- `ask_user_question`, as a form that waits for the answer;
- `review_artifacts`, with a tab per file, and `show_artifact`, in Roam's File pane;
- `introspection_open`, as a card with a link that waits for the person;
- the phases line, above the message box.

Two parts of a Recipe do not run yet: its extensions' hooks, which include the
Operator's block on destructive git commands; and `documents`.

The plugin ships inside `@introspection-ai/recipes`, marked alpha. It does nothing
until someone installs it in Roam, and then only in projects with a Recipe. Nothing
changes in how we host Recipes. Serving Roam sessions over AG-UI is possible but
separate.

## What the alpha showed

| Question                            | Answer                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Is it light?                        | Yes for this much: a thin plugin over our existing code. Dropping the alpha label also needs the gaps below.                   |
| Does it change how we host Recipes? | No. The Recipe, its tool and our hosts are untouched. Roam is one more place to run a Recipe, with its own server and runtime. |
| Is the experience like the CLI's?   | Close. Questions, reviews, file previews and the phases line work. `@` mentions of skills are not followed.                    |

What ran, each in an automated test:

- A question form with two questions, answered in the browser. The answer came
  back as the call's own result.
- The same question still open after a server restart, then answered with typed
  text.
- Answers and review decisions kept when the person leaves the conversation and
  comes back. Reloading the page clears them.
- An unmodified Recipe tool.
- A Recipe subagent as its own conversation, with its answer returned to the
  call.
- Two subagents in Roam's own list, each opened in Roam's own subagent tab, with
  time, tokens and cost on its card.
- `show_artifact`, opening the file in Roam's own File pane with its Markdown
  rendered. It refuses a file outside the session's folder.
- `review_artifacts`: a tab per file with its Markdown, approve or request changes
  on each, and one submit. The agent gets the same text as in the CLI, because our
  `review.ts` writes it.
- The phases line, moving as skills were read. With five steps it stays on one
  row, with the current step in view.
- The Recipe's instructions and skill list in the prompt.
- A wrong folder corrected in the Recipe's settings.

`pi-roam plugin install npm:@introspection-ai/recipes` also ran against a normal
`pi-roam` server and a registry on the same machine that served this package. It took
31 seconds and needed no restart. That version is not on npm yet. With a real model, the demo Recipe wrote a brief and
opened its preview, for $0.02.

In Roam's Mac app, with the Operator and a real model, a person answered questions,
reviewed three files, and opened a Runtime's page and came back with **Return to
agent**.

**Not shown:** a customer Recipe, several people in one session, or a session that
works on another machine.

### Our Operator, with a real model

We ran the Operator's `build` agent in Roam on `gpt-6.1-sol` twice, the second time
with reviews in place. Its files were not changed. The second run went from the
first message to the review step:

- It asked how to start, which model the new agent should use, and three more
  choices, all in our question form.
- It wrote the brief and three cases and put them in our review form. We approved
  three files and asked for a change to one. It recorded the approvals, made the
  change, and asked again about that file only.
- It drafted the agent, then ran three smoke testers and a reviewer side by side
  through our `agent` tool.
- The phases line moved with it, to `▸ review`.

It ended by previewing its own write-up in Roam's File pane. Roam showed a cost of
$0.40.

The three smoke tests got no reply, so the new agent's behavior is unproven. Each
runs the agent with our CLI in a process of its own. That CLI has its own model
sign-in and none for OpenAI here, so it tried a Bedrock model instead, and the run
was cancelled.

The runs also found gaps the small Recipe could not:

| Gap                                                                                     | Effect in the run                                                                                             |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `documents` is missing, as `introspection_open` then was                                | The build stayed local, so neither was needed.                                                                |
| Extensions that ask Recipes for their session get none, and do nothing without an error | No workspace note, and no guard against destructive git commands. We supplied the note as an `AGENTS.md`.     |
| The CLI has its own model sign-in                                                       | `pi --list-models` did not list the provider Roam was using, so one offered model came from another provider. |
| Roam had no way to pick an agent                                                        | Fixed: `#build` after the folder.                                                                             |

Deployment of a real build is untested.

### What it cost

- **Roam's plugin build refuses most of our package.** It rejects
  `import.meta.url` in plugin code, and any import that is not a package's public
  export. So the plugin loads Recipes through one export, `./roam`, which Roam leaves
  to plain Node. Node loads it with `require()`, so nothing in it can have top-level
  `await`. The page can use only files that also run in a browser, such as
  `review.ts`.
- **Recipe tools are loaded the same way**, and Node caches them. From Roam's
  documentation, a changed tool needs a server restart.
- **Roam's header slot is not drawn in its coding app**, only where another app
  embeds a session, and no slot is above the message box. The plugin takes a part in
  the footer slot and draws its line in the row above the box, where Roam shows
  running subagents. That row is not an official slot, so a Roam release can move it.
- **Roam records the shape of each request's input and answer.** A changed shape
  under the same version turns that request off, so a change needs a new version and
  a migration. Tests that start from an empty Roam do not catch this.
- **Roam drops a form's draft when the person leaves the conversation**, so our forms
  keep theirs in a page slot.
- **Roam opens a file by itself only if the page saw the call running.** Ours ends
  in milliseconds and was sometimes missed, so it waits half a second.
- **The form uses only Roam's design kit** (`elanor-react`, `elanor-markdown`),
  with only a few inline styles for size and position. Roam's Mac app shows the same page in a web view, and
  the forms look the same there.
- **A fresh npm install of Roam 1.11.0 shows bold and italics as raw asterisks.**
  Its Markdown package accepts `marked-cjk-friendly` 0.1.4, which breaks them;
  Roam was built with 0.1.3. This is for Pi to fix.
- **Recipe tools run in Roam's session process**, on the server's computer.
  We have not checked how that fits Roam's permissions.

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

- Someone using our skills in Roam sees the same phase and steps as in the
  terminal.
- An agent can ask one to four questions with described options, multi-select
  and free text. The answer reads the same to the model as it does in the CLI.
- A question survives a server restart and holds no process while it waits.
- The CLI's behavior does not change.

## Non-goals

- Rebuilding what Roam already has: its file pane covers `show_artifact`, its
  subagents bar covers our subagent widget, and its `/` templates cover most of
  the first-run suggestion picker.
- Supporting Pi's CLI and Roam from one plugin entry point.

## Architecture

```mermaid
flowchart TB
  subgraph core["Shared core, in Recipes: no UI, Node or Pi imports"]
    steps["Steps: phases, position"]
    questions["Questions: schema, result text"]
  end

  subgraph cli["Pi extension"]
    footer["Footer status"]
    dialog["Terminal dialog"]
  end

  subgraph plugin["Roam plugin"]
    worker["Worker: ask tool, step tracker"]
    server["Server: request type, phase settings"]
    page["Page: phases line, question form"]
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

This is still to do. Today the plugin uses the existing modules through the `./roam`
export and `review.ts`, and has its own copy of the question's result text.
`src/review.ts` already has the shape the others need.

### Package

The plugin is part of `@introspection-ai/recipes`, so there is one version, and the
plugin always matches the Recipes code it uses:

| Where              | What                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| `src/roam/plugin/` | The plugin, published as source, because Roam builds plugins itself.                                  |
| `src/roam/`        | The `./roam` export that loads a Recipe.                                                              |
| `chord` field      | In `package.json`; tells Roam where the plugin is. Pi's CLI ignores it.                               |
| Optional peer      | `@earendil-works/pi-roam`. Without Roam, nothing more is installed.                                   |
| `typebox`          | Now a dependency as well as a peer, because Roam installs a plugin without its peers.                 |
| `pnpm test:roam`   | Packs the package, installs it with the flags Roam uses, and tests that. A CI job on Node 26 runs it. |

Recipes still supports Node 24. Only Roam needs Node 26.15.1 or later. The plugin's
name is `introspection.recipes`; Roam reserves the `pi.` and `earendil.` prefixes.

## Phases bar

### Where the phases come from

From the Recipe's agent file, as in the CLI: `phases` and the ordered `skills`.
A person adds a Recipe to a project and sets its folder, and there is nothing
else to declare. Skills that Roam finds by itself have no order, so a project
with no Recipe shows no phases.

### Following the step

The worker watches the conversation and applies the core's `advance` to each
skill the agent takes up. Roam has two ways to do that, and both must count:

- **The model reads `SKILL.md`** with `read` or `bash`, as in the CLI. The same
  rule applies: a partial read is not a step.
- **A person mentions the skill** with `@`. Roam puts the skill's text in the
  message, so no read happens. The input entry records the mention.

A script in code mode can also read a file. Those calls run the same tool hooks
as direct ones, so the tracker sees them.

### State

The worker publishes one live object per session: the phase and its steps with
their state. The position is rebuilt from the conversation after a worker restart.

The line shows no clock, unlike the CLI's. Roam shows how long a run takes in the
conversation itself.

### Display

The line above the message box, on the left, is led by the agent's brand and shows `build ✓ brainstorm ▸ draft ◦ review`.
A phase can have five or more steps, so on every host:

- It stays on one row and never makes the message box taller.
- When space is short it scrolls sideways, and `▸` with the current step stays in
  view.

Our managed app needs the same line, built from its own components. The step
rules stay in the shared core, so only the drawing differs. The alpha covers Roam
only.

Running and finished subagents show in Roam's own list above the message box. Its
rows have a name, model, state and time but no tokens, and a plugin can only change
them by replacing the whole list. So each run's card in the conversation carries the
CLI's line instead: `02:14 · ↑9.2k ↓745 · $0.012`. It appears when the run ends.

### Plans and progress

Roam has no plan, to-do list or percentage of its own that we found. It offers
two things to build on:

- **Live run state.** Durable publishes the current run and each tool call,
  including `details` that a running tool can update. A long tool can report
  "12 of 40 files" there and draw it in its tool card. It belongs to one call,
  not to the whole task.
- **The phases line.** It draws whatever our plugin publishes, so the phases bar
  can also carry a plan.

Pi's CLI has only example extensions, `todo` and `plan-mode`. `todo` keeps its
list in the tool's results, so it survives a resume.

Phases and a plan answer different questions. Phases are the method, fixed by
the skill author. A plan is this task's work, written by the agent. So we keep
them apart in the data and together on screen:

```text
build ✓ brainstorm ▸ draft ◦ review · 3 of 7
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
| Roam                                     | The call parks; no process is held                     | The call's result             |

So the wait is asynchronous for the host and blocking for the model. This is the
same model as Claude Code's
[deferred tool calls](https://code.claude.com/docs/en/hooks.md), and the
tool's input already mirrors `AskUserQuestion`. A skill written for one works in
the others.

We do not add a mode where the agent keeps working and the answer arrives later
as a message. Claude's documentation describes no such mode for its question
tool, and it would make the same tool mean two things. In Roam, an agent that
wants that uses Roam's `ask`.

Two details of the form:

- **A typed answer counts.** Each question has a text box, as the CLI's list has a
  row to type in. In Roam this matters more, because a chat message sent during a
  parked call waits until the call ends.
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

| What happened                      | What the model reads                                        |
| ---------------------------------- | ----------------------------------------------------------- |
| Answered                           | One line per question: `<header>: <answer>`                 |
| Some questions skipped             | `<header>: (no answer)` for each of those                   |
| Declined                           | "User declined to answer. Proceed with your best judgment." |
| Typed an answer                    | `<header>: <what they typed>`, after any options picked     |
| Expired, or closed by someone else | New text: nobody answered; don't assume an answer           |
| Stop pressed                       | Nothing. The run ends.                                      |

The form shows one question at a time, as the CLI does. Picking a single-select
option goes on to the next question, and a tab goes back to one.

Expiry gets new text because the existing "unavailable" text says nothing was
shown, which would be untrue. Requests last seven days by default in Roam, and
we keep that.

## Subagents

Mainline Pi has none: its README says it "skips features like sub-agents and plan
mode", and only an example extension adds them. Roam has its own, as a plugin.
They are not part of its runtime, but what they are built on is: Durable lets a
tool call own a child conversation and wait for its answer without holding a
process.

So we keep our `agent` tool, and give each run its own Durable conversation:

| Host                 | How a run is held                                       |
| -------------------- | ------------------------------------------------------- |
| Our CLI and hosts    | As today                                                |
| Roam                 | Our tool starts one of Roam's subagents and parks on it |
| Durable without Roam | Our tool creates the child conversation and parks on it |

The plugin does the Roam row. Going through Roam's subagents also gives us
its subagent list and tabs. Roam's spawn takes no
separate system prompt, so the plugin puts the Recipe agent's instructions at the
start of the task. Creating the conversation ourselves would avoid that, at the
cost of Roam's display.

## Why a plugin, not our own Chord interface

We considered serving an interface that looks like a Roam session and passes
calls to our own runtime. It is more work, not less:

- Roam's page gets a session through `pi.sessions.agent-conversation`. Names
  starting `pi.` are reserved, so a plugin cannot serve it.
- That contract's state is Durable's own view of a conversation. We would have to
  rebuild it from our events, and follow each change to it.
- Settings, permissions, the Inbox and side panes are separate contracts.

A thin plugin with its own page that calls our runtime is possible, but it would
need its own transcript, and would gain little from being in Roam.

**Chord does not map onto AG-UI one for one.** Chord is a general protocol for
typed objects: methods to call, and state that stays in step. AG-UI is a list of
events for one agent run. Going from Durable's state to AG-UI events works today.
The other way loses information, because AG-UI has nothing for the settings,
permissions, Inbox and panes that Roam's page expects.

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

## The rest of a Recipe

### Reviews and `introspection_open`

`review_artifacts` is the same pattern with a different form. It does not yet show what changed since the last review, as the CLI does.
`show_artifact` there shows the file as it is now, without `ref` or `diff`. `introspection_open` is a request
card with a link. Roam runs the Introspection CLI, as Pi's terminal does, for the link and
to hear **Return to agent**, which then closes the card. That return needs the browser on
the computer running Roam, so the card has a **Done** button too.

### MCP servers

The plugin makes a Roam MCP server for each one the Recipe declares, beside the Recipe. Roam
connects and signs in; the plugin refuses a tool the calling agent does not list. It was run
against `https://example-server.modelcontextprotocol.io/mcp`, sign-in included.

| Way                                    | What it takes                                                                                                                                                 | Verdict |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Roam's own MCP servers                 | The plugin's server code makes them and removes them with the Recipe. Roam owns the sign-in. A hook adds the list of allowed tools, which Roam does not have. | Built   |
| Tools from our own MCP runtime         | The plugin connects with our code on `pi-mcp` and registers each tool. We would build the sign-in ourselves.                                                  | No      |
| The session's `mcp` command, as in CLI | The plugin puts the command on the shell's path and serves its socket.                                                                                        | No      |

Roam's servers take an address and nothing else, so one that needs headers or its own OAuth
client is left out and the agent is told. The refused tools stay visible to the model.

None of this needs mcporter. The `mcp` command already connects through `pi-mcp`, and
uses mcporter only when `PI_RECIPES_MCP_CLIENT=mcporter` asks for it, which a server
with an OAuth flow or an HTTP/1 fetch needs. Removing mcporter is separate work.

### A Recipe kind

In Roam, `--recipe` is a "Recipe" you add to a project. Roam's extension points carry
most of it:

| Part of a Recipe   | Route into Roam                                                                                                      | State                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Skills             | Link their folders into the project's `.agents/skills`; no plugin needed                                             | Supported by Roam's code; not run                                                    |
| Skills, isolated   | The plugin lists the Recipe's skills in its own prompt section, and a hook takes Roam's own list out of each request | Ran, with a stray skill in the project; `@` still offers Roam's skills to the person |
| Agent prompt       | A prompt section from the plugin                                                                                     | Ran                                                                                  |
| Phases             | Read from the agent file                                                                                             | Ran                                                                                  |
| Tools without a UI | Collect the definitions they pass to `registerTool` and wrap each as a Roam tool                                     | Ran with one tool                                                                    |
| Tools that ask     | Rebuilt as requests, as this document does for questions                                                             | Ran for `ask_user_question` and `review_artifacts`                                   |
| MCP servers        | Roam's own servers, as described above                                                                               | Ran, with a sign-in                                                                  |
| Subagents          | Our `agent` tool over Roam's subagents                                                                               | Ran with one subagent                                                                |
| Models             | Roam's own                                                                                                           | Needs mapping; not looked at closely                                                 |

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
the server's. The plugin does not handle that case yet.

### Ideas to bring back to the CLI and our platform

- Questions that wait without a process, and survive a restart.
- An inbox of open questions, with rules on who may answer.
- Withdrawing a question once it no longer matters.
- Tying an approval to the exact command the person saw.

## Delivery

Someone who has Roam runs one command and picks a Recipe:

```bash
pi-roam plugin install npm:@introspection-ai/recipes
```

Before we drop the alpha label:

- **The Operator's block on destructive git commands runs.** The plugin runs no
  extension hooks yet.
- **Bold text works on a fresh install of Roam**, which needs Pi's fix.
- **A Recipe's own dependencies need no separate install.** Today they do.
- **The page tests run in CI.** They pass, but only when run by hand.

Each step ships on its own.

1. **Prove the risky parts** with a throwaway plugin. Done.
2. **Ship it as an alpha** inside Recipes. This is that step.
3. **Run extension hooks**, so guards such as the Operator's work.
4. **Run MCP servers.** Done, except those that need headers.
5. **Split the shared core.** No behavior change; the current tests must pass
   untouched.
6. **Try `update_plan`** on real tasks, in the CLI and Roam.
7. **Decide on AG-UI** from how the alpha is used.

### What is still to prove

| Claim                                                             | Evidence so far                                               | If it is wrong                                                |
| ----------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------- |
| A real model picks our question tool over Roam's `ask`            | It did, both times it had a choice to offer                   | Switch Roam's `ask` off where a Recipe is added               |
| A chat message sent while a question is open waits for the answer | Durable places steering messages after the current tool round | Decide what the page says when that happens                   |
| Mentions and skill reads give the same step as the CLI            | Reads ran; mentions are recorded in the conversation          | Follow reads only, and document the gap                       |
| An event stream can go through a Chord route                      | The code reads a body of unknown size piece by piece          | Use a separate port, or ask upstream for a streaming response |

### Tests

- **Core:** the existing step and question tests, run against the new module.
- **Parity:** one set of recorded conversations gives the same steps and result
  text in the CLI and the plugin.
- **Plugin:** Roam's test server with its scripted model. Cover answer, skip,
  decline, typed answer, expiry, Stop, and a server restart while a question is
  open.

## Risks

- **Roam calls itself experimental.** Its plugin API may change. The plugin stays
  thin and states the Roam versions it accepts. A break in Roam needs a Recipes
  release to fix.
- **Two question tools may confuse the model.** We compare which one it picks
  before release. If it picks badly, a workspace can switch Roam's `ask` off.
- **The row above the message box is shared** with Roam's subagents and Share.

## Open questions

1. Does anyone need AG-UI access to a Roam session?
