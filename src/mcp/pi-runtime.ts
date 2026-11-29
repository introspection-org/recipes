import type { McpRuntime } from "./cli/command-context.js";

/** `mcporter` puts the `mcp` command on mcporter's runtime; deprecated, and the only way mcporter loads. */
export const MCP_CLIENT_ENV = "PI_RECIPES_MCP_CLIENT";

export const MCPORTER_DEPRECATION = `${MCP_CLIENT_ENV}=mcporter is deprecated and will be removed; pi-mcp is the default`;

let warnedMcporter = false;

export function usesPiMcpClient(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[MCP_CLIENT_ENV]?.trim() !== "mcporter") return true;
  if (!warnedMcporter) {
    warnedMcporter = true;
    process.stderr.write(`${MCPORTER_DEPRECATION}\n`);
  }
  return false;
}

/** Which client {@link createMcpRuntime} gives a session: mcporter only when {@link MCP_CLIENT_ENV} asks for it. */
export function mcpRuntimeKind(
  env: NodeJS.ProcessEnv = process.env,
): "pi-mcp" | "mcporter" {
  return usesPiMcpClient(env) ? "pi-mcp" : "mcporter";
}

/** The session's MCP runtime, on the client {@link mcpRuntimeKind} picks. */
export async function createMcpRuntime(
  configPath: string | undefined = process.env.MCPORTER_CONFIG,
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpRuntime> {
  // Each client is loaded only here, so a session loads only the one it uses.
  if (mcpRuntimeKind(env) === "pi-mcp")
    return (await import("./pi-mcp-runtime.js")).PiMcpRuntime.fromConfigFile(
      configPath,
      env,
    );
  const { createRuntime } = await import("mcporter");
  return await createRuntime(configPath ? { configPath } : {});
}
