/** Local host: a plain Node HTTP server, one SQLite file per thread, the MCP server at `/mcp`. */
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serveAgUi, type AgUiAgent } from "@introspection-ai/recipes/ag-ui";
import { agentOn, openHarness } from "../agent/agent";
import { serveMcp } from "../mcp/server";

const agentEnv = {
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  AGENT_MODEL: process.env.AGENT_MODEL,
  TOOL_DELAY_MS: process.env.TOOL_DELAY_MS,
};
const port = Number(process.env.PORT ?? 8787);
// Over the network, as any MCP server is reached: this one happens to be served below.
const mcp = { url: process.env.MCP_URL ?? `http://localhost:${port}/mcp` };
const dataDir = process.env.DATA_DIR ?? ".data";
mkdirSync(dataDir, { recursive: true });
const agents = new Map<string, Promise<AgUiAgent>>();

function agentFor(threadId: string): Promise<AgUiAgent> {
  let agent = agents.get(threadId);
  if (!agent) {
    agent = openNodeSqliteStorage(
      join(dataDir, `${encodeURIComponent(threadId)}.sqlite`),
    )
      .then((storage) => openHarness(storage, agentEnv, { mcp }))
      .then((harness) => {
        // Continue a run the last process left unfinished.
        harness.resume();
        return agentOn(harness);
      });
    agents.set(threadId, agent);
  }
  return agent;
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
    : await serveAgUi(await agentFor(threadOf(body)), request);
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
