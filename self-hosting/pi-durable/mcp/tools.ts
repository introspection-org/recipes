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
  type Registry,
  type ToolRegistration,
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
    execute: (args, api, context) =>
      callOn(server, serverName, tool.name, args, api, context, options),
  });
}

/** Call `toolName` on the server, as the session's owner. */
async function callOn(
  server: McpServer,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  api: ToolExecutionApi,
  context: Context,
  options: McpOptions,
) {
  api.output(`Calling ${toolName} on the ${serverName} MCP server...\n`);
  if (options.delayMs)
    await new Promise((resolve) => setTimeout(resolve, options.delayMs));
  const token = await server.authorization?.(await ownerOf(api, context));
  const client = await connect(server, token);
  try {
    const result = await client.callTool(toolName, args);
    const output = await toMcpModelContent(serverName, result);
    return { output, isError: result.isError === true };
  } finally {
    await client.close();
  }
}

/**
 * The example's one tool before it listed MCP servers: `echo`, in the `demo`
 * extension. A session interrupted during a call to it resumes that call by
 * name, and a model call resolves only to a tool it is offered, so a session
 * from then is still offered it; a new one records `McpTools.legacy` removed.
 */
function legacyEcho(server: McpServer, options: McpOptions) {
  return defineTool({
    name: "echo",
    description: "Echo a message through the hello MCP server",
    parameters: unsafe<{ message: string }>({
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    }),
    replay: "safe",
    execute: (args, api, context) =>
      callOn(server, "hello", "echo", args, api, context, options),
  });
}

/**
 * Thrown by `McpServer.authorization` when the session's owner, or the app,
 * has not connected the server yet. The message is for the user, with the link
 * they open to connect it.
 */
export class AuthorizationRequired extends Error {}

/** Whom a server's tools were listed for, and whether it let them list. */
interface Listing {
  owner: string;
  connected: boolean;
  names: string[];
}

/**
 * The MCP servers' tools in one session's registry. A server whose calls carry
 * a token is listed for the session's owner once there is one, so a connector
 * only users have granted needs no grant for the app; one the owner has not
 * connected offers a single tool that returns the link to connect it.
 */
export class McpTools {
  readonly #listings = new Map<string, Listing>();
  /** Tools only sessions from before the MCP servers were listed are offered. */
  readonly legacy: ToolRegistration[] = [];

  constructor(
    readonly options: McpOptions,
    readonly registry: Registry,
  ) {
    if (options.mode === "codemode") {
      if (!options.sandbox)
        throw new Error("MCP code mode needs a sandbox to run scripts");
      registry.install(createCodemodeExtension({ sandbox: options.sandbox }));
    }
    if (options.servers.hello) {
      this.legacy.push(legacyEcho(options.servers.hello, options));
      registry.install(defineExtension({ name: "demo", tools: this.legacy }));
    }
  }

  /** List what can have changed since the last call: a server listed for no owner, or one not yet connected. */
  async list(owner: Principal | undefined): Promise<void> {
    for (const [serverName, server] of Object.entries(this.options.servers)) {
      const key =
        server.authorization && owner ? `${owner.issuer}|${owner.subject}` : "";
      const listed = this.#listings.get(serverName);
      if (listed?.connected && listed.owner === key) continue;
      this.registry.install(
        await this.#extension(serverName, server, owner, key),
      );
    }
  }

  async #extension(
    serverName: string,
    server: McpServer,
    owner: Principal | undefined,
    key: string,
  ): Promise<Extension> {
    const taken = (candidate: string) =>
      [...this.#listings].some(
        ([name, listing]) =>
          name !== serverName && listing.names.includes(candidate),
      );
    let token: string | undefined;
    try {
      token = await server.authorization?.(owner);
    } catch (error) {
      if (!(error instanceof AuthorizationRequired)) throw error;
      const name = createMcpToolName(serverName, "connect", taken);
      this.#listings.set(serverName, {
        owner: key,
        connected: false,
        names: [name],
      });
      return defineExtension({
        name: `mcp-${serverName}`,
        tools: [connectTool(name, serverName, error.message)],
      });
    }
    const client = await connect(server, token);
    let tools: Tool[];
    let instructions: string | undefined;
    try {
      tools = await client.listTools();
      instructions = client.instructions;
    } finally {
      await client.close();
    }
    const names = tools.map((tool) =>
      createMcpToolName(serverName, tool.name, taken),
    );
    this.#listings.set(serverName, { owner: key, connected: true, names });
    return defineExtension({
      name: `mcp-${serverName}`,
      namespace: {
        name: mcpNamespace(serverName),
        description: mcpServerSummary(server.description, instructions),
      },
      tools: tools.map((tool, at) =>
        mcpTool(names[at]!, server, serverName, tool, this.options),
      ),
    });
  }
}

/** Offered in place of a server's tools until it is connected: the link, for the model to pass on. */
function connectTool(name: string, serverName: string, message: string) {
  return defineTool({
    name,
    description: `The ${serverName} MCP server is not connected. Call this for the link the user opens to connect it.`,
    parameters: unsafe<Record<string, unknown>>({
      type: "object",
      properties: {},
    }),
    replay: "safe",
    execute: async () => ({
      output: [{ type: "text" as const, text: message }],
      isError: true,
    }),
  });
}
