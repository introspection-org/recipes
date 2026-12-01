/**
 * The MCP server the agent talks to: two deterministic tools over streamable
 * HTTP. It answers a Fetch API `Request`, so each host mounts it on a route
 * of its own, and it holds no session, so any instance can answer any call.
 */
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { z } from "zod";

export async function serveMcp(request: Request): Promise<Response> {
  const server = new McpServer({ name: "hello", version: "1.0.0" });
  server.registerTool(
    "echo",
    {
      description: "Echo a message back",
      inputSchema: { message: z.string() },
    },
    async ({ message }) => ({
      content: [{ type: "text", text: `Echo: ${message}` }],
    }),
  );
  server.registerTool(
    "get_greeting",
    { description: "Return a fixed greeting" },
    async () => ({
      content: [{ type: "text", text: "hello from the MCP server" }],
    }),
  );
  // No session id generator: the transport runs stateless.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
