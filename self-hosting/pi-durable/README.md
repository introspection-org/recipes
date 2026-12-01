# Self-hosting a durable agent behind AG-UI

One agent, three hosts. The agent runs on
[`pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable), which
checkpoints every model turn and tool call, and is served over the
[AG-UI](https://docs.ag-ui.com) HTTP protocol by
[`@introspection-ai/recipes/ag-ui`](../../docs/ag-ui.md). A stock AG-UI client
talks to any of the three the same way.

| Host       | Entry point              | A thread's storage                      | Wakes an unfinished run       |
| ---------- | ------------------------ | --------------------------------------- | ----------------------------- |
| Node       | `hosts/node.ts`          | One SQLite file per thread, in `.data/` | The process, when it restarts |
| Cloudflare | `hosts/cloudflare.ts`    | A Durable Object's SQLite               | The object's alarm            |
| Vercel     | `app/api/ag-ui/route.ts` | A Workflow World session                | The World's queue             |

Everything else is shared:

- `agent/agent.ts` is the agent: its one tool, its model, and `openHarness()`,
  which each host calls with its own storage.
- `agent/durable-agent.ts` is the AG-UI source. `pi-durable` exposes committed
  state through a watch instead of emitting events, so the source reports the
  difference between one view and the next as AG-UI events.

This example does not run a Recipe. Recipes builds its sessions on Pi's
coding-agent session, which `pi-durable` does not use, so the agent here is
defined directly against `pi-durable`. It shows the hosting shape the AG-UI
adapter makes possible.

## Run it locally

No credential is needed: without `ANTHROPIC_API_KEY`, a scripted model answers
every message with one tool call and a reply.

```bash
npm install --legacy-peer-deps
```

Start one host:

```bash
npm run node
```

```bash
npm run cloudflare
```

```bash
npm run vercel
```

Then send a turn with a stock AG-UI client. The URL is `http://localhost:8787/`
for Node and Cloudflare, and `http://localhost:3000/api/ag-ui` for Vercel:

```bash
npm run try -- http://localhost:8787/
```

`try` takes a thread id and a message after the URL. Send a second turn with
the same thread id, before or after restarting the host, and it continues the
same conversation.

## Deploy

**Cloudflare.** `npm run cloudflare:deploy`. Set the model key with
`wrangler secret put ANTHROPIC_API_KEY`.

**Vercel.** Deploy the directory as a Next.js project. Set
`ANTHROPIC_API_KEY` in the project's environment.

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

## Versions

The three hosts share one install, so they share one version of Pi:

- **Pi is pinned to 1.4.0.** `durable-harness` 0.0.2, the Vercel integration,
  reaches into `pi-durable` internals that changed in 1.5. Version 1.4.0 is the
  newest it works with, and it already has the Cloudflare storage and the wake
  hook the Cloudflare host needs.
- **The `@workflow/*` packages are pinned through `overrides`** to the versions
  `durable-harness` 0.0.2 was built against. Newer ones refuse the way it
  starts a session.
- **`--legacy-peer-deps`** skips `durable-harness`'s optional peers for the
  harnesses this example does not use.

Raise all three together when a newer `durable-harness` is released.

## Checked, and not

Checked locally, with the scripted model and a stock `@ag-ui/client`
`HttpAgent`: each host streams the reply and the tool call, and continues a
thread after the host restarts. `next build` succeeds.

Not checked: a deployment to either platform, a real model, and a run cut off
mid-turn (the Cloudflare alarm and the Vercel queue never fired in these short
runs). `next dev` and `next build` print `Cannot find module as expression is
too dynamic` from a dependency's dynamic import; the route works regardless.
