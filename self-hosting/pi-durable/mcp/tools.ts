/**
 * The agent's MCP servers, as tools: each server's own `tools/list`, called
 * through `pi-mcp`, Pi's MCP client. In `tools` mode the model calls them
 * directly; in `codemode` mode it writes scripts that call them, through
 * `pi-durable`'s code mode, and is never offered them itself.
 */
import type { Context } from "@earendil-works/chord/context";
import {
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  mcpNamespace,
  mcpServerSummary,
  McpClient,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toMcpModelContent,
  type Tool,
} from "@earendil-works/pi-mcp";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { unsafe } from "@earendil-works/pi-schema";
import { owner, type Principal } from "../agent/identity";

export interface McpServer {
  /** The server's streamable HTTP endpoint. */
  url: string;
  /** Headers every request carries, such as a static API key. */
  headers?: Record<string, string>;
  /**
   * How requests reach it. Unset, they go over the network. A host that
   * serves the MCP server itself can hand the request straight to its handler.
   */
  fetch?: (request: Request) => Promise<Response>;
  /**
   * A bearer token for the server, fetched for each call: for the session's
   * owner when it has one, else for the app. Unset, calls carry no token.
   */
  authorization?: (owner: Principal | undefined) => Promise<string>;
  /** One line for the system prompt; else the server's own instructions. */
  description?: string;
}

/** The agent's MCP servers, by name. A name becomes the tools' prefix: `mcp__<name>__<tool>`. */
export type McpServers = Record<string, McpServer>;

export interface McpOptions {
  servers: McpServers;
  /** `tools` (default): the model calls MCP tools. `codemode`: it calls them from scripts. */
  mode?: "tools" | "codemode";
  /** Runs code mode's scripts; required for `codemode`. */
  sandbox?: CodemodeSandboxBase;
  /** Milliseconds each MCP call waits first, so a run can be interrupted mid-call. */
  delayMs?: number;
}

async function connect(
  server: McpServer,
  token: string | undefined,
): Promise<McpClient> {
  const client = new McpClient({
    name: "self-hosting-agent",
    version: "1.0.0",
  });
  const { fetch: route } = server;
  await client.connect(
    new StreamableHttpTransport({
      url: server.url,
      headers: {
        ...server.headers,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      // One request per call: no server-to-client stream to keep open.
      openGetStream: false,
      ...(route
        ? { fetch: (input, init) => route(new Request(input, init)) }
        : {}),
    }),
  );
  return client;
}

/** Read from the session, not the request: a run resumed with no request still acts for its owner. */
async function ownerOf(
  api: ToolExecutionApi,
  context: Context,
): Promise<Principal | undefined> {
  const claimed = await api.snapshot(owner, context);
  return claimed?.subject
    ? { issuer: claimed.issuer, subject: claimed.subject }
    : undefined;
}

function mcpTool(
  name: string,
  server: McpServer,
  serverName: string,
  tool: Tool,
  options: McpOptions,
) {
  const schema = normalizeMcpInputSchema(tool.inputSchema);
  const annotations = tool.annotations;
  return defineTool({
    name,
    description: tool.description ?? tool.title ?? tool.name,
    parameters: unsafe<Record<string, unknown>>(schema),
    // A tool that changes nothing may run again after a restart cuts it off.
    replay:
      annotations?.readOnlyHint || annotations?.idempotentHint
        ? "safe"
        : "unsafe",
    // In code mode, and for a schema a model API would refuse, only scripts call it.
    ...(options.mode === "codemode" || !isMcpInputSchemaDeclarable(schema)
      ? { callers: ["tools"] as const }
      : {}),
    execute: async (args, api, context) => {
      api.output(`Calling ${tool.name} on the ${serverName} MCP server...\n`);
      if (options.delayMs)
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const token = await server.authorization?.(await ownerOf(api, context));
      const client = await connect(server, token);
      try {
        const result = await client.callTool(tool.name, args);
        const output = await toMcpModelContent(serverName, result);
        return { output, isError: result.isError === true };
      } finally {
        await client.close();
      }
    },
  });
}

/** One extension per server, from its `tools/list`, and code mode over them when asked. */
export async function mcpExtensions(options: McpOptions): Promise<Extension[]> {
  if (options.mode === "codemode" && !options.sandbox)
    throw new Error("MCP code mode needs a sandbox to run scripts");
  const taken = new Set<string>();
  const extensions: Extension[] = [];
  for (const [serverName, server] of Object.entries(options.servers)) {
    // Listing is the app's, before any user: a server that lists only for a user needs `tools` declared otherwise.
    const client = await connect(
      server,
      await server.authorization?.(undefined),
    );
    let tools: Tool[];
    let instructions: string | undefined;
    try {
      tools = await client.listTools();
      instructions = client.instructions;
    } finally {
      await client.close();
    }
    extensions.push(
      defineExtension({
        name: `mcp-${serverName}`,
        namespace: {
          name: mcpNamespace(serverName),
          description: mcpServerSummary(server.description, instructions),
        },
        tools: tools.map((tool) => {
          const name = createMcpToolName(serverName, tool.name, (candidate) =>
            taken.has(candidate),
          );
          taken.add(name);
          return mcpTool(name, server, serverName, tool, options);
        }),
      }),
    );
  }
  if (options.mode === "codemode")
    extensions.push(createCodemodeExtension({ sandbox: options.sandbox! }));
  return extensions;
}
