# Self-hosting a durable agent behind AG-UI

One agent, three hosts. The agent runs on
[`pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable), which
checkpoints every model turn and tool call. It is served over the
[AG-UI](https://docs.ag-ui.com) HTTP protocol by
[`@introspection-ai/recipes/ag-ui`](../../docs/ag-ui.md), and its one tool
calls an MCP server. A stock AG-UI client talks to any of the three hosts the
same way.

| Host       | Entry point              | A thread's storage                      | Wakes an unfinished run       | MCP server at |
| ---------- | ------------------------ | --------------------------------------- | ----------------------------- | ------------- |
| Node       | `hosts/node.ts`          | One SQLite file per thread, in `.data/` | The process, when it restarts | `/mcp`        |
| Cloudflare | `hosts/cloudflare.ts`    | A Durable Object's SQLite               | The object's alarm            | `/mcp`        |
| Vercel     | `app/api/ag-ui/route.ts` | A Workflow World session                | The session's next request    | `/api/mcp`    |

Everything else is shared:

- `agent/agent.ts` is the agent: `openHarness()`, which each host calls with
  its own storage, models and MCP servers. `agent/models.ts` holds the
  providers and the `router/auto` model that picks the primary or the
  fallback for each request.
- `mcp/tools.ts` turns each MCP server's tools into the agent's, through
  `pi-mcp`, Pi's MCP client, and optionally puts them behind code mode.
  `mcp/server.ts` is the `hello` server: `echo` and `get_greeting` over
  streamable HTTP, stateless.
- `fake/model.ts` is the fake: a `fake` provider whose `scripted` model stands
  in for an LLM in tests and when trying the example without a key, selected
  as any model is, with `AGENT_MODEL=fake/scripted`. Nothing under `agent/`
  imports it.
- `createDurableAgUiAgent` from `@introspection-ai/recipes/ag-ui` serves the
  conversation. `pi-durable` exposes committed state through a watch instead
  of emitting events, so the source reports the difference between one view
  and the next as AG-UI events.

This example does not run a Recipe. Recipes builds its sessions on Pi's
coding-agent session, which `pi-durable` does not use, so the agent here is
defined directly against `pi-durable`. It shows the hosting shape the AG-UI
adapter makes possible.

## Run it locally

No credential is needed with `AGENT_MODEL=fake/scripted`: the fake model in
`fake/model.ts` answers every message by calling the `hello` server's `echo`
and reporting what came back. Otherwise a host needs a model credential (see
[Choose a model](#choose-a-model)) and refuses to start without one.

One command installs the example and starts a host. Pick one:

```bash
AGENT_MODEL=fake/scripted ./scripts/run.sh --node
```

```bash
AGENT_MODEL=fake/scripted ./scripts/run.sh --cloudflare
```

```bash
AGENT_MODEL=fake/scripted ./scripts/run.sh --vercel
```

The script runs `pnpm install` and starts the host. It takes its settings from
the environment, never from arguments: the model settings and keys,
`MCP_SERVERS`, `MCP_MODE`, `TOOL_DELAY_MS` and `MCP_URL`, as described below. For Cloudflare it writes
them to `.dev.vars`, which is where `wrangler dev` reads a Worker's variables.

Then send a turn with a stock AG-UI client. The URL is `http://localhost:8787/`
for Node and Cloudflare, and `http://localhost:3000/api/ag-ui` for Vercel:

```bash
pnpm try http://localhost:8787/ thread-1 "hello"
```

The reply ends with `The hello MCP server answered: Echo: hello`. Send another
turn with the same thread id, before or after restarting the host, and it
continues the same conversation.

## Watch a session remember

Pick a number, N. `pnpm recall:restart` asks a session `what is N * 2`, stops
the host with SIGINT as Ctrl+C does, starts it again, and asks `what is last
answer - 1` from a new client. The answer, 2N - 1, can only come from the
session's stored conversation:

```bash
pnpm recall:restart --node           # or --vercel, --cloudflare
pnpm recall:restart --node --manual  # you run the host and press Ctrl+C
```

It asks for N in a terminal, reads it from `NUMBER`, or picks one. It fails
unless a different process answers the follow-up, and it checks each request
body: the follow-up carries the one new user message and no history. Last, it
asks the same follow-up on a session never asked, which must find no last
answer. It runs the host with `AGENT_MODEL=fake/scripted`; the fake model
reads `last answer` from the conversation, as a real model would.

`pnpm recall <url>` asks both questions against a host already running;
`--first` asks only the first and prints the session id, and `pnpm recall
<url> <session id>` asks the follow-up, after a restart or a redeploy.

The host closes a session's harness when each response ends, so even without
a restart the second request reopens the session from storage. On Vercel a
session id (`wrun_...`) reaches the session from any instance; a thread name
such as `thread-1` is mapped to one only in the instance's memory.

## Watch a run survive a restart

`TOOL_DELAY_MS` makes the tool wait before its MCP call, which leaves time to
stop the host mid-run. `RUN_ID` names the run, so sending it again joins that
run instead of starting another.

```bash
AGENT_MODEL=fake/scripted TOOL_DELAY_MS=6000 ./scripts/run.sh --node
```

```bash
RUN_ID=run-1 pnpm try http://localhost:8787/ thread-2 "hello"
```

Stop the host while the client is waiting on the tool, start it again with the
first command, and send the second command again. The client receives the run
from its start: the tool call is made again, and the answer follows. Sent once
more after the run has finished, the same command reads the whole run back at
once.

On Cloudflare, a restarted Worker resumes the run from its alarm, about a
minute later, whether or not a request arrives.

## Choose a model

A host registers each provider it has a credential for. Each calls its
platform's own gateway, so the provider keys stay with the gateway:

| Host            | Provider                | Credential                                                                                          | Default model                                                                           |
| --------------- | ----------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Vercel and Node | `vercel-ai-gateway`     | The deployment's OIDC token on Vercel, or `AI_GATEWAY_API_KEY`                                      | `nvidia/nemotron-3.5-lightning-free`, falling back to `recursive/flint-v1.1`, both free |
| Cloudflare      | `cloudflare-ai-gateway` | `CLOUDFLARE_API_KEY`, with `CLOUDFLARE_ACCOUNT_ID`; `CLOUDFLARE_GATEWAY_ID` is `default` unless set | `gpt-5.4-nano`, falling back to `claude-haiku-5-5`                                      |
| Any             | `anthropic`             | `ANTHROPIC_API_KEY`                                                                                 | `claude-sonnet-5-5`                                                                     |
| Any             | `fake`                  | None: for tests and trying the example                                                              | `scripted`                                                                              |

Two settings pick the models, each as `provider/model`:

- `AGENT_MODEL`, the primary. Unset, it is the default model of the first
  provider with a credential, Anthropic before the gateway.
- `AGENT_FALLBACK_MODEL`, which answers when the primary fails before
  answering, such as `vercel-ai-gateway/openai/gpt-5.6-sol` behind a Claude
  primary. Unset, it is the provider's default fallback when the primary is
  its default too, and none otherwise.

```bash
AGENT_MODEL=vercel-ai-gateway/anthropic/claude-opus-5.5 \
AGENT_FALLBACK_MODEL=vercel-ai-gateway/anthropic/claude-sonnet-5.5 \
  ./scripts/run.sh --node
```

Every session records one model, `router/auto`, a virtual model in the manner
of Pi's own (`registerVirtualModel` in the coding agent). Each request after a
user message goes to the primary, and to the fallback if the primary fails
before it answers; a tool follow-up stays on the model that handled the turn.
Each response records the model that actually answered. Because a session
names the router and not a model, changing either setting moves every session
on the next request, and none is stranded on a model that is gone. Sessions
created before the router name their own model, and still open while its
provider is configured.

**On Vercel no key is needed.** The host passes the deployment's own OIDC token
to AI Gateway, so the deployment holds no provider key: the gateway holds the
provider credentials, your own (BYOK) or Vercel's. Locally, `vercel env pull`
writes a development `VERCEL_OIDC_TOKEN`, which the Node host uses the same
way.

## Identify the user

Set `AUTH_ISSUER` and every request must carry the user's JWT as
`Authorization: Bearer <token>`. The host verifies it against the issuer's
JWKS before the run starts: the signature, `iss`, `exp`, and `aud`, which
defaults to `authenticated`.

- **Supabase:** `AUTH_ISSUER=https://<project-ref>.supabase.co/auth/v1`, and the
  client sends the session's access token. The keys are read from
  `<issuer>/.well-known/jwks.json`, so the project must sign with asymmetric
  keys: a project still on the legacy shared secret has no JWKS to verify
  against.
- **Another issuer:** set `AUTH_JWKS_URL` when its keys are elsewhere, and
  `AUTH_AUDIENCE` to the audience its tokens carry.

A stock AG-UI client sends the header with `new HttpAgent({ url, headers: {
authorization: `Bearer ${token}` } })`; `AUTH_TOKEN=<jwt> pnpm try ...` does so.

The first verified request records its user on the session, in the session's
own storage, and a request from any other user is refused with `403`. On Node
and Cloudflare each user's thread ids are also their own, so two users sending
`thread-1` reach two sessions. On Vercel a session id (`wrun_...`) reaches the
session from anywhere, so the recorded owner is what keeps it to its user.
A run resumed with no request, after a restart or by the World's queue, still
knows whose it is: the tool reads the owner from the session, never from the
request.

Unset, requests are not authenticated, as before.

## Connect the authenticated hello MCP

The host's own MCP server needs no credential. The public hello server,
`https://example-server.modelcontextprotocol.io/mcp`, requires OAuth, as the
[`hello-mcp` connector](https://github.com/introspection-org/recipe-harbor-mcp-agent)
does on Introspection. On Vercel, [Vercel Connect](https://vercel.com/docs/connect/quickstart)
holds that grant, so neither the deployment nor the agent holds a token:

```bash
vercel link
vercel connect create example-server.modelcontextprotocol.io --name hello-mcp
vercel connect list   # the connector id to use below
```

Set `HELLO_MCP_CONNECTOR` to that id. The agent then asks Connect for a token
as the session's owner when it has one and as the app when it does not, both to
list the server's tools and on each call, and sends it as a bearer token, so a
connector only users have granted needs no grant for the app. Until the owner
has connected, the server offers one tool, `mcp__hello__connect`, that returns
Connect's authorization link for the model to pass on; the next request lists
the real tools. The deployment authenticates to Connect with its OIDC token, so
this works on Vercel, and on Node after `vercel env pull`; the Cloudflare host
keeps its own MCP server.

The token is in the Function's memory for the call. That is the trust point on
Vercel: the harness is your code, not the model's. Commands the model writes
belong in a Vercel Sandbox, whose network policy can inject a credential at its
firewall so that code never sees it.

## Give the agent a shell

On the Vercel host, `WORKSPACE` gives the model Pi's own `read`, `write`,
`edit` and `bash` tools on a workspace of the session's own. Commands never run
on the Function's disk, processes or environment.

| `WORKSPACE` | What `bash` runs on                                                                                            | Files                                                                                      | What it costs                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| unset       | Nothing: the agent has the `echo` tool only                                                                    | None                                                                                       | Nothing more                                                                       |
| `virtual`   | just-bash, a bash interpreter in JavaScript: builtins and text tools, no network, no `git`, `node` or `python` | In the session's log: each call's changes commit with its result, so they survive restarts | Function time only                                                                 |
| `sandbox`   | A Vercel Sandbox VM: a full Linux shell, with packages installed on demand                                     | On a Drive of the session's, which outlives every VM                                       | VM time, only once a command runs: a session that never uses the shell boots no VM |

The sandbox is sized to keep its cost small: 1 vCPU, kept warm for a minute
after a turn so a quick follow-up attaches without booting again, and
`SANDBOX_VM_SECONDS` of VM time per session (default 900) before its calls
fail. Its network reaches package registries and GitHub only; set
`SANDBOX_ALLOW` to a comma-separated list of hosts to change that. The VM
holds no credential: a command that needs one gets it from a header transform
on the Sandbox's network policy, outside the VM, or stays in a tool of yours.

With the fake model, `run: <command>` calls `bash`:

```bash
AGENT_MODEL=fake/scripted WORKSPACE=virtual pnpm vercel
pnpm try http://localhost:3000/api/ag-ui thread-1 "run: echo hi > notes.txt && ls"
```

The sandbox needs a linked Vercel project (`vercel link`); without one each
call answers that it was not run and why. The Node and Cloudflare hosts have no
workspace: the virtual one needs the Workflow World the Vercel host stores its
sessions in, and Cloudflare's Sandbox SDK has no pi-durable environment yet.

## When to move to the managed platform

[`../PLATFORM.md`](../PLATFORM.md) compares this example, built out on Vercel
or Cloudflare, with the managed Introspection platform, feature by feature, and
says what moving between them takes, in either direction.

## MCP servers

The agent's tools are its MCP servers' tools. At start, the agent lists each
server's tools through [`pi-mcp`](https://www.npmjs.com/package/@earendil-works/pi-mcp),
Pi's MCP client, and names each one `mcp__<server>__<tool>`, as Pi does.

- **`hello`** is always there. Node and Vercel call the host's own MCP route
  over HTTP, the way any remote MCP server is reached; Cloudflare hands the
  request to its own handler, since a Worker need not leave the network to
  reach itself. `MCP_URL` points `hello` at another server.
- **`MCP_SERVERS`** adds more, as JSON in the `mcpServers` shape of Pi's own
  MCP configuration. Each entry is a streamable HTTP server, with optional
  `headers` and, on the Vercel and Node hosts, a Vercel Connect `connector`
  that issues each user's token:

  ```bash
  MCP_SERVERS='{"docs": {"url": "https://mcp.example.com/mcp", "connector": "docs"}}'
  ```

**Code mode.** `MCP_MODE=codemode` puts the MCP tools behind one `codemode`
tool: the model writes a script that calls `tools.mcp__<server>__<tool>(...)`,
as many times as it needs, and gets back only what the script returns. It runs
in a QuickJS sandbox from `pi-codemode`, on every host, and is durable: a
script cut off by a restart replays its tool results and carries on. The model
is not offered the MCP tools themselves in this mode.

A tool call may run again if the host restarts mid-call. A tool its server
annotates `readOnlyHint` or `idempotentHint` is replayed; any other is not,
and a call cut off by a restart ends as an error the model sees. The `hello`
server's tools change nothing and say so.

## Deploy

**Cloudflare.** `pnpm cloudflare:deploy`. Set the model key with
`wrangler secret put CLOUDFLARE_API_KEY`, and the account and gateway ids as
variables. A first deployment to a new
`workers.dev` subdomain refuses TLS connections for a few minutes, until its
certificate is issued.

The deploy workflow deploys the Worker too, when run by hand with
`cloudflare` checked, or on a push to main once the repository variable
`PI_DURABLE_DEPLOY_CLOUDFLARE` is `true`; it is off by default. It deploys
`ag-ui-pi-durable-staging` (`wrangler.jsonc`'s `staging` environment) on the
scripted model and checks it, then on its own model and checks that; with
`production` it deploys `ag-ui-pi-durable` and checks it. A gateway model
needs AI Gateway unified billing credits or provider keys stored on the
gateway. It needs the
`build` environment's `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit) and the
variable `CLOUDFLARE_ACCOUNT_ID`, which it passes to each Worker on every
deploy, with `CLOUDFLARE_PI_DURABLE_GATEWAY_ID` if set; the gateway is
otherwise the account's `default`. Put each Worker's gateway key once:

```bash
pnpm wrangler secret put CLOUDFLARE_API_KEY --env staging
pnpm wrangler secret put CLOUDFLARE_API_KEY
```

**Vercel.** From this folder, `vercel deploy` (or `vercel build` then
`vercel deploy --prebuilt`, as `.github/workflows/deploy-pi-durable.yml`
does) deploys it; the project needs no Git connection and no Root Directory.
It calls AI Gateway with the deployment's OIDC token, so it needs no model key. The committed
`pnpm-lock.yaml` is what makes Vercel install with pnpm, which the pinned
`@workflow/*` versions and the `durable-harness` patch depend on.

Vercel Authentication protects a deployment's own address, which both you and
the agent call: the agent reaches its MCP route at `https://$VERCEL_URL/api/mcp`.
Create a secret under the project's Settings → Deployment Protection →
Protection Bypass for Automation, then redeploy. Vercel sets it in the
deployment as `VERCEL_AUTOMATION_BYPASS_SECRET`, and the agent sends it to its
own MCP route. Set the same variable where you run `pnpm try` or
`pnpm recall`, and they send it too:

```bash
VERCEL_AUTOMATION_BYPASS_SECRET=<secret> pnpm try https://<deployment> thread-1 hello
```

Without a secret, set `MCP_URL` to a public domain's `/api/mcp`, and call the
agent on that domain.

`pnpm vercel:check`, with that variable set, deploys a preview on the scripted
model and checks it: the agent's call to its hello MCP server, then
`pnpm recall`. `pnpm vercel:check <url>` checks a deployment already made on
the scripted model, and `pnpm vercel:check --real <url>` one on a real model, a `*.workers.dev` URL included,
where only the MCP call is checked. The deploy workflow, run by hand with
`vercel` checked, or on a push to main once the repository variable
`PI_DURABLE_DEPLOY_VERCEL` is `true`, runs both on each preview before it
moves the staging domain, and the real one after a production deploy; it reads the secret from the `build` environment's
`VERCEL_AUTOMATION_BYPASS_SECRET`.

A deployment with no `AGENT_MODEL` answers with two models AI Gateway's free
tier serves at no cost, `nvidia/nemotron-3.5-lightning-free` and, when it
fails, `recursive/flint-v1.1`. Set `AGENT_MODEL`, and `AGENT_FALLBACK_MODEL` if
you want one, to a stronger model on a paid plan.

## Things to know

- **A closed connection does not stop the run.** The run is durable, so it
  finishes without a listener. Pass `onDisconnect: "abort"` to `agentOn()` if a
  client's stop button should stop it.
- **A retried request joins its run.** The AG-UI `runId` is the submission's
  request id, so the same `runId` never starts a second run.
- **The conversation lives on the server.** A stock client resends its whole
  history each run; only the new user message is read.
- **Text arrives in small batches, not per token.** `pi-durable` commits a
  partial reply about every 100 ms.
- **Vercel names its own sessions.** A World assigns each session an id, so the
  route maps a client's thread id to one in memory, which holds for a single
  instance. It also reports the session id in a `CUSTOM` event named
  `session`: a client that sends that id as its `threadId` reaches the session
  from any instance. A deployment with clients that keep their own thread ids
  needs that map in a store every instance reads.
- **Interrupts are not supported.** A run that carries AG-UI `resume` entries
  or tool results is refused with `unsupported_input`, so a tool cannot pause
  the run for the user's answer. Without a pause/resume host the built-in
  `ask_user_question` tool tells the model to ask in its reply instead
  ([Interactions](../../docs/interactions.md)).
- **Subagents are not durable.** The session holds the agent's own
  conversation, not the runs its `agent` tool starts: those live in the host
  process, with a status snapshot under `.pi/agents/`. A run in progress when
  the process ends, on a crash, a restart or a redeploy, is shown as
  `interrupted` and is not resumed, and on Vercel the snapshot goes with the
  instance. This example's agent starts no subagents.

## The model behind it

How the source handles a disconnect, a retry and a conversation shared with
another run is modelled in TLA+ ([`specs/agents/Durable.tla`](../../specs/agents/README.md))
and checked by TLC. Two scripts tie that model to the real library:

```bash
pnpm assumptions
```

checks what the model assumes about a `pi-durable` conversation: how a busy
one queues a turn, and what aborting a submission or the conversation does.
Run it after moving `pi-durable`.

```bash
pnpm conformance
```

runs the source against a real conversation through the scenarios the model
explores, with two requests sharing one conversation, and checks the model's
invariants on what the code did.

## Versions

- **`just-bash` and `@vercel/sandbox`** resolve to the 3.x versions
  `durable-harness` 0.0.2 declares as its peers; the lockfile holds them there.
- **Pi 1.9.** The `@earendil-works` packages move together, those Recipes and
  `durable-harness` install as peers included: the lockfile holds one copy of
  each.
- **`durable-harness` 0.0.2**, the Vercel integration, was built against the
  storage contract `pi-durable` had before 1.5. `hosts/vercel.ts` adapts its
  storage to the current one, in about twenty lines. Remove the adapter when a
  `durable-harness` built for the current contract is released.
- **The `@workflow/*` packages are pinned through `overrides`** in
  `pnpm-workspace.yaml` to the versions `durable-harness` 0.0.2 was built
  against. Newer ones refuse the way it starts a session.
- **`durable-harness` 0.0.2 is patched** (`patches/`, applied by pnpm). It
  named a session's journal Hook `hook_<run ulid>`, the id the hosted Workflow
  service now reserves for a run's start Hook, so creating a session on Vercel
  failed with `start-hook-id-reserved`. The patch gives that Hook its own id;
  replay finds it by token. Drop the patch with the adapter above.

## Test it

```bash
pnpm test
```

runs `test/`, with `node:test`, on the fake model, end to end over AG-UI. It
checks that:

- an MCP call reaches a server that accepts only a signed request, with the
  session owner's signed JWT, and the server sees that owner; an agent without
  a credential cannot list the server's tools;
- the router answers with the fallback when the primary fails, and without a
  fallback the failure reaches the client;
- the router calls each model with its own provider's stored credential;
- in code mode the model reaches the MCP tool only through a `codemode`
  script, and gets its answer;
- each server's tools are named under that server;
- a session refuses a second user, also after it is reopened.

## Checked, and not

Checked locally on all three hosts, with the fake model and a stock
`@ag-ui/client` `HttpAgent`:

- The reply streams, and the tool's MCP call reaches the server and comes back.
- A thread continues after the host restarts.
- A run interrupted mid-call resumes after a restart and is rejoined by its
  run id. On Cloudflare the alarm resumed it with no request.
- `next build` succeeds, and the package typechecks.

`pnpm recall:restart` passes on the Node and Vercel hosts: the follow-up is
answered by a new process, carries no history, and fails once the session's
store is deleted.

A deployment to Cloudflare has answered a turn from the same client. A
deployment to Vercel has answered a turn, including the tool's MCP call over
the public domain, and recalled a session's last answer on a production
deployment made after the session's first turn.

On the Node host, against a local issuer's JWKS: a request with no token, or
with a token for another audience, is refused with `401`; two users sending the
same thread id reach two sessions; a session records its owner and refuses a
second user with `403`, also after it is reopened; and with
`HELLO_MCP_CONNECTOR` set and no Vercel credential, the tool reports the
missing OIDC token to the model.

On the Vercel host under `next dev`, with `WORKSPACE=virtual`: `bash` runs,
and a file it wrote is read back on the next turn and after the host restarts.
With `WORKSPACE=sandbox` and no linked project, a call answers that it was not
run and names the missing project.

Not checked: a real model, a run resumed on a deployed host, and on Vercel a
run resumed by the World's queue with no request. Nor, since they need a
Vercel project: AI Gateway with the OIDC token or a key, the Cloudflare AI
Gateway,
a Vercel Connect connector for the hello MCP and its authorization link,
a Vercel Sandbox VM, a real
Supabase token, and identity on the Cloudflare and Vercel hosts.
