/** Local host: a plain Node HTTP server, one SQLite file per thread, the MCP server at `/mcp`. */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Harness } from "@earendil-works/pi-durable";
import { serveAgUi, type AgUiAgent } from "@introspection-ai/recipes/ag-ui";
import { agentOn, openHarness } from "../agent/agent";
import {
  claimSession,
  threadKey,
  Unauthorized,
  unauthorizedResponse,
  verifyRequest,
  type Principal,
} from "../agent/identity";
import { anthropicDirect, vercelAIGateway } from "../agent/models";
import { hostModels } from "./model";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { mcpMode, mcpServersFrom } from "../mcp/config";
import { connectAuthorization, helloMcp } from "../mcp/connect";
import { serveMcp } from "../mcp/server";
import type { McpOptions } from "../mcp/tools";

const env = {
  AGENT_MODEL: process.env.AGENT_MODEL,
  AGENT_FALLBACK_MODEL: process.env.AGENT_FALLBACK_MODEL,
  MCP_SERVERS: process.env.MCP_SERVERS,
  MCP_MODE: process.env.MCP_MODE,
};
const models = hostModels(
  [
    ...anthropicDirect(process.env.ANTHROPIC_API_KEY),
    // `vercel env pull` writes a development OIDC token, which AI Gateway accepts in place of a key.
    ...vercelAIGateway(
      process.env.AI_GATEWAY_API_KEY ?? process.env.VERCEL_OIDC_TOKEN,
    ),
  ],
  env,
  "AI_GATEWAY_API_KEY (or run `vercel env pull`)",
);
const port = Number(process.env.PORT ?? 8787);
const identityEnv = {
  AUTH_ISSUER: process.env.AUTH_ISSUER,
  AUTH_JWKS_URL: process.env.AUTH_JWKS_URL,
  AUTH_AUDIENCE: process.env.AUTH_AUDIENCE,
};
const mode = mcpMode(env);
// Over the network, as any MCP server is reached: `hello` happens to be served below.
const mcp: McpOptions = {
  servers: mcpServersFrom(
    env,
    helloMcp(
      {
        HELLO_MCP_CONNECTOR: process.env.HELLO_MCP_CONNECTOR,
        MCP_URL: process.env.MCP_URL,
      },
      { url: process.env.MCP_URL ?? `http://localhost:${port}/mcp` },
    ),
    connectAuthorization,
  ),
  mode,
  sandbox: mode === "codemode" ? new CodemodeSandbox() : undefined,
  delayMs: Number(process.env.TOOL_DELAY_MS ?? 0) || 0,
};
const dataDir = process.env.DATA_DIR ?? ".data";
mkdirSync(dataDir, { recursive: true });
const threads = new Map<
  string,
  Promise<{ harness: Harness; agent: AgUiAgent }>
>();

function threadFor(key: string, file: string) {
  let thread = threads.get(key);
  if (!thread) {
    thread = openNodeSqliteStorage(join(dataDir, `${file}.sqlite`))
      .then((storage) => openHarness(storage, { models, mcp }))
      .then(async (harness) => {
        // Continue a run the last process left unfinished.
        harness.resume();
        return { harness, agent: await agentOn(harness) };
      });
    threads.set(key, thread);
  }
  return thread;
}

async function serveRun(request: Request, body: Buffer): Promise<Response> {
  let principal: Principal | undefined;
  try {
    principal = await verifyRequest(request, identityEnv);
    const threadId = threadOf(body);
    const key = threadKey(principal, threadId);
    // An anonymous thread keeps the file it always had; a user's is hashed,
    // since an issuer and a subject are not file names.
    const { harness, agent } = await threadFor(
      key,
      principal
        ? createHash("sha256").update(key).digest("hex")
        : encodeURIComponent(threadId),
    );
    if (principal) await claimSession(harness, principal);
    return await serveAgUi(agent, request);
  } catch (error) {
    if (error instanceof Unauthorized) return unauthorizedResponse(error);
    throw error;
  }
}

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const request = new Request(`http://localhost${req.url}`, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    body: body.length ? body : undefined,
  });
  const response = req.url?.startsWith("/mcp")
    ? await serveMcp(request)
    : await serveRun(request, body);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  const reader = response.body?.getReader();
  res.on("close", () => void reader?.cancel());
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
});

/** The thread picks the storage, so it is read before the handler takes the body. */
function threadOf(body: Buffer): string {
  try {
    const sent = JSON.parse(body.toString()).threadId;
    return typeof sent === "string" && sent ? sent : "default";
  } catch {
    // `serveAgUi` answers a body that is not JSON.
    return "default";
  }
}

server.listen(port, () =>
  console.log(`AG-UI agent on http://localhost:${port}/`),
);
