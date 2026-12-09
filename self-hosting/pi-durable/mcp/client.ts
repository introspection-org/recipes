/** Calls one tool on an MCP server over streamable HTTP and returns its text. */
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { Principal } from "../agent/identity";

export interface McpBinding {
  /** The server's streamable HTTP endpoint. */
  url: string;
  /**
   * How requests reach it. Unset, they go over the network. A host that
   * serves the MCP server itself can hand the request straight to its handler.
   */
  fetch?: (request: Request) => Promise<Response>;
  /**
   * A bearer token for the server, fetched for each call, for the session's
   * owner when it has one. Unset, the call carries no credential.
   */
  authorization?: (owner: Principal | undefined) => Promise<string>;
}

export async function callMcpTool(
  binding: McpBinding,
  name: string,
  args: Record<string, unknown>,
  owner?: Principal,
): Promise<string> {
  const { fetch: route } = binding;
  const token = await binding.authorization?.(owner);
  const client = new Client({ name: "self-hosting-agent", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(binding.url), {
      ...(route
        ? { fetch: (input, init) => route(new Request(input, init)) }
        : {}),
      ...(token
        ? { requestInit: { headers: { authorization: `Bearer ${token}` } } }
        : {}),
    }),
  );
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    if (result.isError) throw new Error(text || `MCP tool ${name} failed`);
    return text;
  } finally {
    await client.close();
  }
}
