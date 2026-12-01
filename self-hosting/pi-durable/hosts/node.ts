/** Local host: a plain Node HTTP server, one SQLite file per thread. */
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serveAgUi, type AgUiAgent } from "@introspection-ai/recipes/ag-ui";
import { agentOn, openHarness } from "../agent/agent";

const agentEnv = {
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  AGENT_MODEL: process.env.AGENT_MODEL,
};
const dataDir = process.env.DATA_DIR ?? ".data";
mkdirSync(dataDir, { recursive: true });
const agents = new Map<string, Promise<AgUiAgent>>();

function agentFor(threadId: string): Promise<AgUiAgent> {
  let agent = agents.get(threadId);
  if (!agent) {
    agent = openNodeSqliteStorage(
      join(dataDir, `${encodeURIComponent(threadId)}.sqlite`),
    )
      .then((storage) => openHarness(storage, agentEnv))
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
  // The thread picks the storage, so it is read before the handler takes the body.
  let threadId = "default";
  try {
    const sent = JSON.parse(body.toString()).threadId;
    if (typeof sent === "string" && sent) threadId = sent;
  } catch {
    // `serveAgUi` answers a body that is not JSON.
  }
  const request = new Request(`http://localhost${req.url}`, {
    method: req.method,
    body: body.length ? body : undefined,
  });
  const response = await serveAgUi(await agentFor(threadId), request);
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

const port = Number(process.env.PORT ?? 8787);
server.listen(port, () =>
  console.log(`AG-UI agent on http://localhost:${port}/`),
);
