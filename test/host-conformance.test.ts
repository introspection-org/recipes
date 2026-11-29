import { describe, it } from "vitest";
import { createAgentSession } from "../src/session.js";
import { hostConformanceCases } from "../src/test-utils.js";
import { noNativeMcpClient } from "./helpers/mcp-clients.js";

const NATIVE_CLIENT_CASES = new Set([
  "fails closed on an unbound required MCP server",
  "materializes inline MCP bindings without a local config file",
]);

// Recipes runs its own conformance suite so the public cases cannot drift
// from createAgentSession.
describe("host conformance: createAgentSession", () => {
  for (const conformanceCase of hostConformanceCases({
    createSession: (options) => createAgentSession(options),
  })) {
    it(
      conformanceCase.name,
      async (ctx) => {
        ctx.skip(
          noNativeMcpClient && NATIVE_CLIENT_CASES.has(conformanceCase.name),
          "needs the native mcp-client",
        );
        await conformanceCase.run();
      },
      30_000,
    );
  }
});
