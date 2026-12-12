# Managed or self-hosted

[`pi-durable/`](pi-durable/README.md) runs a durable Pi agent on Node, Vercel
or Cloudflare with no Introspection service behind it. This page compares that
stack, built out as far as each host allows, with the managed Introspection
platform, and says what moving from one to the other takes.

## Why teams move to the managed platform

This example gets an agent talking on infrastructure you already run, and for
an agent that only converses and calls MCP tools, that may be all you need.
The work begins once the agent is in front of customers:

- **It gets better from production.** Observations are synthesized and
  clustered from real conversations, judges score them, and experiments
  compare changes. None of this exists self-hosted; you would be building an
  evaluation platform beside your agent.
- **Each customer is isolated.** A Data Plane per region or customer, a
  sandbox per task with deny-by-default egress, and secrets that never enter
  the sandbox. Revoking access reaches every Data Plane.
- **Your expertise is versioned, not hard-coded.** Agents, prompts, skills,
  tools and evals live in a Recipe you review and release like code. A
  self-hosted agent is defined in application code instead.
- **Your users connect once.** Managed connectors hold and refresh each user's
  OAuth tokens, and every outbound call carries a short-lived token minted for
  that user.
- **Your clients get a full API.** Tasks, conversations, events, metrics, the
  SDKs and the CLI. Self-hosted, a client gets an AG-UI stream and nothing else
  unless you build it.

Start here to learn how a durable Pi agent works. Move to managed when the
agent needs a real shell, more than one customer, or evidence about how it
behaves.

## What each provides

**Example** is what `pi-durable/` does today. **Build** is what you would write
or wire up yourself on that host. _Off by default_ marks a managed feature that
exists but is enabled per Data Plane; _in progress_ marks one still being
built.

| Capability                     | Managed platform                                                                                                              | Vercel                                                                                                                                                           | Cloudflare                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Durable sessions**           | Each task's run is durable; a sandbox that stalls is recovered                                                                | Example: Workflow World session                                                                                                                                  | Example: Durable Object, resumed by its alarm                                                  |
| **Client API**                 | `/v1/tasks` and the Introspection SDKs and CLI; a task's stream carries AG-UI events                                          | Example: AG-UI only                                                                                                                                              | Example: AG-UI only                                                                            |
| **Recipes**                    | Version-controlled Recipes: agents, prompts, skills, tools, evals, baked into the runtime image                               | Build: not the host but the harness: a Recipe loads as extensions to Pi's coding agent, which `pi-durable` cannot load, so the example defines its agent in code | Build: as Vercel                                                                               |
| **Sandbox and shell**          | A pod per task with the Recipe's toolchain, provisioned on demand; external sandbox providers _off by default_                | Example: `WORKSPACE=virtual` (just-bash) or `sandbox` (a Vercel Sandbox VM per session)                                                                          | Build: the Sandbox SDK has no `pi-durable` environment yet                                     |
| **Egress control**             | Deny-by-default egress per session: only declared endpoints are reachable                                                     | Example: the Sandbox's network allowlist; the Function itself is unrestricted                                                                                    | Build: Sandbox SDK outbound Workers                                                            |
| **Credential injection**       | Secrets held outside the sandbox and injected by the egress into requests to the endpoint that owns them                      | Build: header transforms on the Sandbox network policy; Vercel environment variables for the Function                                                            | Build: outbound Workers; Worker secrets                                                        |
| **Models**                     | Per-project providers and keys, no key in the sandbox; a primary and a fallback model; Envoy AI Gateway _off by default_      | Example: Vercel AI Gateway with the deployment's OIDC token; a primary and a fallback through a router model                                                     | Example: Cloudflare AI Gateway; a primary and a fallback, as on Vercel                         |
| **MCP servers and connectors** | Managed connectors with per-user OAuth, held and refreshed by the platform; their tools offered directly or through code mode | Example: any HTTP MCP servers through `pi-mcp`, offered directly or through code mode; Vercel Connect issues each user's token                                   | Example: HTTP MCP servers and code mode, as on Vercel; Build: OAuth and token storage yourself |
| **End-user identity**          | Session JWTs per user; identity assertions, where your backend signs `{ user_id }` for its users                              | Example: verifies a bearer JWT from your issuer (Supabase, for one) against its JWKS, and binds the session                                                      | Example: as Vercel, in the Worker                                                              |
| **Signed outbound requests**   | Short-lived JWTs minted per user for MCP servers and tools; per-request signing (WAG, RFC 9421) _in progress_                 | Build: Connect issues the connector's token, not a signature of yours                                                                                            | Build                                                                                          |
| **Telemetry**                  | OpenTelemetry from inside the sandbox, timings on top of durability, conversations and events in ClickHouse                   | Build: Vercel session tracing covers the Function; export spans to Langfuse or another OTLP backend                                                              | Build: Workers traces and logs; OTLP export                                                    |
| **Improvement loop**           | Routines for observation synthesis and clustering, judges, experiments, the Operator                                          | Build: none of it exists here                                                                                                                                    | Build                                                                                          |
| **Tenancy and governance**     | Organizations, projects, RBAC, a Data Plane per region or customer, revocation that reaches every Data Plane, audit, billing  | Build: one project per deployment; your own auth and audit                                                                                                       | Build                                                                                          |

## What it costs to run

The example is cheapest where the agent mostly talks: a serverless host bills
for the time a request runs, and a session at rest costs only its storage. A
shell changes that. Each piece above is buildable on Vercel or Cloudflare, but
together they are what the managed platform runs: a sandbox per task with the
Recipe and its toolchain baked in, egress allowlists and credential injection
per task, the identity behind those credentials, telemetry from inside the
sandbox, and recovery when a sandbox stalls.

| Your agent needs                                                                                    | Run it                                                  |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Conversation, model calls, MCP tools                                                                | Self-hosted on a serverless host, as here: the cheapest |
| Scratch files                                                                                       | Self-hosted, with `WORKSPACE=virtual`                   |
| A real shell now and then: `git`, package installs, running code                                    | Self-hosted with `WORKSPACE=sandbox`, or managed        |
| A shell as its working environment, isolation per customer, or improvement from production evidence | Managed                                                 |

## Moving from managed to self-hosted

What you have to rebuild, in the order a running agent needs it:

1. **Clients.** The Introspection SDKs, the CLI and `/v1/tasks` are not served
   by a self-hosted host. Each client that creates tasks, polls them or reads
   their events moves to AG-UI: a stock `@ag-ui/client` `HttpAgent` posts a
   run and reads its events as a stream. Conversation history, files, metrics
   and events have no API at all unless you build one.
2. **The agent.** A Recipe does not run on `pi-durable`: it loads as
   extensions to Pi's coding agent. Define the agent in code, as
   `agent/agent.ts` does. The Recipe's prompt, its models and its MCP
   servers carry over by hand (steps 4 and 5); its skills, evals and its own
   tools do not.
3. **Identity.** Point `AUTH_ISSUER` at the issuer your users already sign in
   with. An integration that asserts identity by signing `{ user_id }` with
   its own key keeps working if that key's JWKS is published and the token
   carries an audience.
4. **Models.** Put provider keys in the host's gateway, not the host, and set
   `AGENT_MODEL` and `AGENT_FALLBACK_MODEL` to the Recipe's primary and
   fallback.
5. **MCP servers and connectors.** List each server in `MCP_SERVERS`, and set
   `MCP_MODE=codemode` if the Recipe uses code mode. Register each server that
   needs a user's token with the host's connector service (Vercel Connect), or
   hold its OAuth tokens yourself.
6. **Shell and egress**, if the agent needs them: a workspace, its network
   allowlist and the credentials it may use, per the table above.
7. **Telemetry and evaluation.** Export spans to an OTLP backend; judges,
   synthesis and clustering have no self-hosted equivalent.

## Moving from self-hosted to managed

The agent's tools and prompt become a Recipe, the issuer becomes the project's
identity provider, and the gateway keys become project providers. Clients
start runs through `/v1/tasks` or the SDKs instead of posting to an AG-UI
endpoint; a task's stream carries AG-UI events, so the code that renders a run
carries over. Nothing
the self-hosted stack stores, sessions included, is imported.
