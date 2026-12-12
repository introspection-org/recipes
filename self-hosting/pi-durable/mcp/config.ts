/**
 * The MCP servers a host's environment names. `hello` is always there;
 * `MCP_SERVERS` adds more as JSON in the `mcpServers` shape Pi's own MCP
 * configuration uses, for streamable HTTP servers:
 *
 *     {"docs": {"url": "https://mcp.example.com/mcp", "headers": {"x-api-key": "..."}}}
 *
 * On Vercel an entry may name a Vercel Connect `connector` instead of
 * carrying a credential.
 */
import { validateMcpServerConfig } from "@earendil-works/pi-mcp";
import type { Principal } from "../agent/identity";
import type { McpOptions, McpServer, McpServers } from "./tools";

export interface McpEnv {
  MCP_SERVERS?: string;
  /** `tools` (default) or `codemode`. */
  MCP_MODE?: string;
  TOOL_DELAY_MS?: string;
}

export function mcpServersFrom(
  env: McpEnv,
  hello: McpServer,
  connector?: (
    name: string,
  ) => (owner: Principal | undefined) => Promise<string>,
): McpServers {
  const servers: McpServers = { hello };
  if (!env.MCP_SERVERS) return servers;
  const entries = JSON.parse(env.MCP_SERVERS) as Record<string, unknown>;
  for (const [name, raw] of Object.entries(entries)) {
    const checked = validateMcpServerConfig(name, raw);
    if (checked.kind === "invalid")
      throw new Error(`MCP_SERVERS.${name}: ${checked.error}`);
    if (checked.kind !== "http")
      throw new Error(
        `MCP_SERVERS.${name}: only HTTP servers run on a serverless host`,
      );
    const { url, headers, description } = checked.config;
    const named = checked.config.connector;
    if (named !== undefined && (typeof named !== "string" || !connector))
      throw new Error(
        `MCP_SERVERS.${name}: connector needs Vercel Connect, on the Vercel or Node host`,
      );
    servers[name] = {
      url,
      headers,
      description: typeof description === "string" ? description : undefined,
      authorization: typeof named === "string" ? connector!(named) : undefined,
    };
  }
  return servers;
}

export function mcpMode(env: McpEnv): McpOptions["mode"] {
  const mode = env.MCP_MODE || "tools";
  if (mode !== "tools" && mode !== "codemode")
    throw new Error(`MCP_MODE: ${mode}; use tools or codemode`);
  return mode;
}
