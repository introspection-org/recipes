# MCP configuration

MCP authorization is the intersection of two fail-closed policy gates: the
package boundary and the subset selected by an agent. The authorized server must
also have a reachable endpoint, supplied either by a package-declared MCP
manifest or by a local/host binding. A binding supplies connectivity; it never
expands authorization.

```text
package policy  ∩  selected-agent policy  =  authorized tools
       package.json#pi.mcp             agents/*.yaml#mcp
                              +
 endpoint from package manifest or local/host binding
                              ↓
                 CLI or Pi-registered tools
```

## 1. Declare the package boundary

`package.json#pi.mcp` declares the servers a Recipe may use and the maximum
tool set available from each one. It can also reference portable MCP manifests.

```json
{
  "pi": {
    "mcp": {
      "manifests": ["mcp.json"],
      "servers": [
        {
          "id": "contacts",
          "required": true,
          "tools": {
            "include": ["search_contacts", "get_contact"],
            "exclude": []
          }
        }
      ]
    }
  }
}
```

Prefer exact tool names. `"*"` explicitly permits the package-visible tool set,
including tools a server may add later; patterns such as `search_*` are invalid.

`manifests` is always an array of Recipe-relative paths or globs. Singular
`manifest` and string shorthand are invalid. A server marked
`"required": true` must resolve to a bound endpoint at session materialization
or the session fails closed rather than starting without the capability.

In `mode: tools` and `mode: codemode`, a required server must also be
discovered when the session starts: `codemode` waits up to
`PI_RECIPES_MCP_CONNECT_TIMEOUT_MS` (default 30 seconds) for it to connect. A session skips that check for a server only when both of these hold:

- the server's declaration sets `"discovery": "defer"` (default `"require"`),
  so the Recipe chooses which servers may be skipped and an unmarked one is
  always checked;
- the host passes `mcpDiscovery: "defer"` because it boots the session only to
  prepare it, such as building and caching its workspace. The declaration is
  part of the Recipe, so every session sees it; this condition keeps a session
  that does work, including one that checks the Recipe by calling its tools,
  from skipping the server.

Mark a server that cannot answer where the Recipe is prepared, such as a
stand-in reachable only from where tasks run.

## 2. Choose an agent mode and narrow access

An agent selects a subset of the package-permitted servers and tools. It cannot
add capability that the package did not declare.

```yaml
tools:
  - bash
mcp:
  mode: cli
  servers:
    contacts:
      include:
        - search_contacts
```

Omitting a server—or the entire agent `mcp` block—means no access. `exclude`
removes exact names after inclusion and always wins. MCP tools are selected here,
not in the agent's ordinary `tools` list.

`mode: cli` creates the session-local `mcp` command.

`mode: tools` registers every authorized MCP tool with Pi. Server-local
`defer` selectors control which authorized tools start hidden from the model;
`eager` subtracts exceptions from that deferred set:

```yaml
mcp:
  mode: tools
  servers:
    contacts:
      include: ["*"]
      defer: ["*"]
      eager:
        - search_contacts
```

Omit `defer` to expose every authorized tool immediately. Use `defer: ["*"]`
to hide all authorized tools for a server, then optionally list exact tools in
`eager` to expose those tools at startup. Both fields accept exact tool names
or a sole `"*"` selector. `eager` wins when a tool matches both fields, but
neither field can authorize a tool excluded by `include`/`exclude`.

Deferred tools remain authorized and discoverable. Recipes registers them with
Pi's `deferred` exposure and, when at least one connector or MCP tool is
deferred, activates Pi's `tool_search`. Calling it ranks the deferred tools by
the words in their names, descriptions and input schemas (BM25, default limit 8) and declares the best matches for the next model request. Pi records the
change in the session, so loaded tools survive resume. It never grants access
beyond the Recipe manifest and agent policy. Recipes also registers `mcp_search` as a
compatibility alias when MCP tools are deferred.

`mode: codemode` runs the agent's MCP servers on Pi's own MCP support, inside
the Pi process, with no `mcp` command and no daemon. The model sees a `codemode`
tool, and its scripts call each authorized tool as
`tools.mcp__<server>__<tool>(args)`, finding tools with `searchTools()` and
getting the whole MCP result back. `eager` tools are also declared to the model
directly:

```yaml
mcp:
  mode: codemode
  servers:
    contacts:
      include: ["*"]
      eager:
        - search_contacts
```

Tools outside the authorized set cannot be called, from a script or otherwise.
`defer` is invalid in codemode, since every tool but the `eager` ones is already
off the model's declarations.

`defer` and `eager` are invalid in CLI mode. An omitted agent `mcp` block
inherits its base policy. Once a child declares `mcp`, the complete block
replaces the inherited policy; restate its mode, servers, authorization, and
activation selectors. This makes external capability changes reviewable at the
derived agent. Every resolved agent owns its mode independently.

### Keep a server behind a tool

A server can sit behind one of the agent's own tools, so the model sees that
one stable tool and the Recipe can change or compare the providers behind it.
The productivity tools (`mail`, `calendar`, `drive`) work this way, as does
`web_search` with its providers' servers ([Web search](search/README.md#declare-the-servers)):

```yaml
tools: [mail]
mcp:
  mode: cli
  servers:
    gmail:
      include: ["*"]
      behind: [mail]
```

`behind` lists the tools allowed to call the server: each must be in the
agent's `tools`, and the list is never empty. Its tools are reachable only from
inside a call of one of those tools, through `ctx.executeTool(mcpToolName(server,
tool), args)`, and a call from inside a codemode script the tool runs counts.
Recipes refuses every other call before it reaches the server: one the model
makes, one from a codemode script, and one from any other tool, each with a
result that names the tool to call instead.

Whatever the agent's mode, such a server runs on Pi's own MCP client, as in
codemode, and stays out of the `mcp` command and the tools-mode daemon. The
model is not told about it: its tools are not declared, codemode does not list
them, `tool_search` does not find them, and Pi's list of MCP servers in the
system prompt leaves it out. `required` and discovery behave as in codemode: a
required server must connect before the first turn, and a call through the
front tool waits for one still connecting. `defer` and `eager` are invalid
with `behind`.

What Pi cannot hide: a codemode script can still see the tools' names through
`searchTools()`, `describeTool()` and `ALL_TOOLS`, though calling one is
refused. The record of the front tool's nested calls (`nestedCalls` on its
result) stays in the session file and is never sent to the model. The guard
holds calls inside the Pi process; it is no network boundary, so a sandbox
that must not reach the server's endpoint at all needs that enforced by the
host's egress and credential rules.

## 3. Supply endpoint configuration

A referenced MCP manifest can carry a portable configured endpoint and catalog.
When connectivity varies by environment, provide an endpoint and credential
references in `.pi/mcp.local.json` for local runs, or through a host binding:

```json
{
  "servers": [
    {
      "id": "contacts",
      "transport": "streamable_http",
      "url": "https://contacts.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${CONTACTS_MCP_TOKEN}"
      }
    }
  ]
}
```

The `${CONTACTS_MCP_TOKEN}` reference is resolved from the environment at launch,
so export it before running the recipe locally:

```bash
export CONTACTS_MCP_TOKEN='...'
pi --recipe . --agent agent
```

Do not commit or distribute `.pi/mcp.local.json` when it holds a real
endpoint or credential; Recipe validation rejects local configuration. Commit
`.pi/mcp.local.example.json` when a binding template is helpful.

The one committed form validation accepts is an evaluation binding: every
server is an id `package.json` declares, named once, `streamable_http` to a
loopback URL (`http://localhost:<port>/...`, `127.0.0.0/8` or `::1`) or a
single-label host such as a compose service (`http://fakes:7353/<id>/mcp`),
with no `auth` flow and no `command`. Such a file can only stand a fake that
runs beside the Recipe in for a declared server, so it distributes nothing
reachable elsewhere: a name without a dot resolves only on the evaluation's own
network. A host that runs evaluations reads it in place of its own bindings for
the ids it names. An id the package does not declare would be ignored at run
time, so validation rejects it rather than let a misspelling fall through to the
live endpoint. An environment reference in
the URL is not expanded in a committed binding, so write the literal loopback
address. A host binds its own endpoint and credential system to the same
shape. A binding overrides a package-manifest endpoint with the same id,
but a server that the package or selected agent does not permit remains
unavailable.

When the local file is absent, manifest-supplied endpoints remain usable.
Required servers that need environment-specific bindings fail closed until the
local Pi environment or embedding host supplies them.

### Bind a provider's API host

The vendor APIs a Recipe's own code calls (productivity, search and issues
providers, channel adapters) are bound by host in `.pi/api.local.json`, the
counterpart of `.pi/mcp.local.json`: an evaluation sends a host to a fake, and
a developer to a local or staging server.

```json
{
  "apis": [
    { "host": "graph.microsoft.com", "url": "http://localhost:7353/microsoft" },
    {
      "host": "www.googleapis.com",
      "url": "https://staging.example.com",
      "headers": { "Authorization": "Bearer ${STAGING_TOKEN}" }
    }
  ]
}
```

- **Entry.** `host` is a bare hostname, once per file. `url` is an absolute
  `http(s)` URL, optionally with a path prefix. `headers` are set on every
  request to the host. `${VAR}` in `url` and `headers` is resolved from the
  environment.
- **Lookup.** An inline `apiBindings` option (`createAgentSession`), then the
  file `PI_RECIPES_API_LOCAL_CONFIG` names, then `<cwd>/.pi/api.local.json`,
  then `<recipeDir>/.pi/api.local.json`. An empty file binds nothing.
- **Declared hosts only.** A host must be one the session's loaded providers
  and adapters declare: `capabilities.hosts` of the productivity and issues
  providers and the channel adapters (Slack: `slack.com`, `files.slack.com`),
  and `host`/`hosts` of the search providers when the Recipe declares
  `pi.search`. An undeclared host, a host bound twice, a malformed file or a
  `url` that is not absolute fails the session at start.

A request to a bound host goes to `url` plus its own path and query:
`GET https://graph.microsoft.com/v1.0/me` is sent as
`GET http://localhost:7353/microsoft/v1.0/me`. It carries
`x-forwarded-host: <host>`, `x-forwarded-proto: https` and, when `url` has a
path, `x-forwarded-prefix: <that path>`, so a server that builds absolute links
(a next-page link, an upload session's `Location`) replaces its own scheme,
host and prefix with `https://<host>` and answers with the vendor's URLs. Its
`Authorization`, `Proxy-Authorization`, API-key headers and session carriers
are removed before the entry's headers are set. A bound host needs no egress
credential lane, so productivity, search and Slack tools run under a local
Pi against what the file binds.

The binding sits in front of `globalThis.fetch` in the Pi process, outside a
host's managed proxy fetch, so the proxy sees the rewritten URL. Traffic
outside the Pi process (a Python subprocess, `curl`) is not covered. A session
created with `createAgentSession` reports what it bound as `apiBindings`
(`declaredHosts`, and `bound` with each host's `url`). Do not commit a file
that holds a real endpoint or credential.

## Use capabilities from an agent

In CLI mode, Recipes creates a session-local `mcp` command containing only the
selected agent's authorized tools. Delegating to another agent does not grant
the parent direct access to that child's MCP capabilities. Search shows each
match's full contract, so the next step is the call: `mcp call` for one, `mcp
run` for two or more in one script.

```bash
mcp search "contact lookup"
mcp call contacts.search_contacts --json '{"query":"Ada Lovelace"}'
```

The command is headless and cannot add servers, mutate configuration, or start
browser authentication.

The command's connections run on `@earendil-works/pi-mcp`. mcporter's runtime
is deprecated and runs only when `PI_RECIPES_MCP_CLIENT=mcporter` asks for it;
each process that does prints one deprecation line to stderr. pi-mcp refuses a
server bound with an OAuth flow or `httpFetch: "node-http1"`, and a command run
without a session config, naming that variable rather than falling back to
mcporter. The command, its arguments, output and exit codes, and `mcp run`
scripts are the same on either. It keeps one connection per server for
the daemon's life, sends a request again only when the server never ran it (a
refused connect answered with a transient status, or an expired MCP session),
retries reads after a transient failure, never sends a `tools/call` twice, and
cancels a call on the server when the command is interrupted. See [MCP authentication](mcp-auth.md) for OAuth and
hosted binding details, and [Recipes extension](pi-extension.md) for the
full session contract.

On pi-mcp, the Pi process serves the command's socket for the life of the
session, in a directory only its user can enter, and closes it when the
session ends. It runs up to 32 commands and calls at once and queues the rest.
A shell with no session listening, such as a process that outlives its
session, starts the same server as a standalone daemon, and a session that
opts into mcporter always uses the standalone daemon.

In tools mode, each Pi session—including each delegated child session—gets its
own registered tool catalog and active set. The MCP daemon and mcporter config
remain private to those wrappers; shell tools do not receive an `mcp` command,
`MCPORTER_CONFIG`, or MCP session path. On pi-mcp a tool call goes straight to the server
the session's process hosts, with the same authorization, timeout and
cancellation, rather than through its socket.

In codemode, Pi's MCP support connects each server in the background when the
session starts and keeps no state outside the session: no `mcp.json` is read
and no OAuth credential is stored. A Recipe extension calls an MCP tool with
`ctx.executeTool(mcpToolName(server, tool), args)`, `mcpToolName` coming from
`@introspection-ai/recipes/mcp`. Each Recipe extension tool waits for servers
still connecting before it runs; a tool that calls no MCP tool can declare
`reachesTools: () => []` to skip the wait, or name the servers it reaches
(`() => ["mcp__contacts"]`). Every call, a script's nested ones included, passes
through Pi's `tool_call` and `tool_result` hooks. A binding that authenticates
with an OAuth flow is not supported in codemode; bind it with a header.

Pi receives each tool's MCP input schema. If the server declares
`outputSchema`, Recipes retains and validates it locally against successful
`structuredContent`; providers do not currently receive it as a tool
declaration field. Text, image, resource, resource-link, audio, and structured
results are normalized to Pi tool results. Duplicate structured JSON text is
removed, errors become ordinary failed tool calls, and model-visible text is
bounded to 50 KiB or 2,000 lines by default.
