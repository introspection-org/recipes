import { nativeMcpClientPath } from "../../src/mcp/index.js";
import {
  MCP_CLIENT_ENV,
  MCPORTER_DEPRECATION,
} from "../../src/mcp/pi-runtime.js";

/** `pnpm test` and CI build the native `mcp-client`; a plain vitest run skips what needs it. */
export const noNativeMcpClient = !nativeMcpClientPath();

/** mcporter is deprecated and opt-in, so its tests run only when the run sets PI_RECIPES_MCP_CLIENT=mcporter. */
export const mcporterNotChosen =
  process.env[MCP_CLIENT_ENV]?.trim() !== "mcporter";

/** A child's output less the line a run on mcporter prints first. */
export function withoutMcporterDeprecation(output: string): string {
  return output.replace(`${MCPORTER_DEPRECATION}\n`, "");
}

/** Inline bindings for a `linear` server that nothing listens on. */
export const linearMcpBindings = {
  servers: [
    {
      id: "linear",
      transport: "streamable_http" as const,
      url: "http://127.0.0.1:9/mcp",
    },
  ],
};
