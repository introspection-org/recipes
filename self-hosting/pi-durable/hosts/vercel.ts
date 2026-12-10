/**
 * Vercel host: the session's storage is a Workflow World, and a wake reopens
 * the session with this opener. `withDurableHarness` finds the `resumeWith`
 * call and loads this module in the route that consumes the queue.
 */
import type { Harness } from "@earendil-works/pi-durable";
import { getVercelOidcToken } from "@vercel/oidc";
import { resumeWith } from "durable-harness/pi-durable";
import { openHarness } from "../agent/agent";
import {
  InlineCodemodeSandbox,
  loadQuickJSWasm,
} from "@earendil-works/pi-codemode";
import { anthropicDirect, vercelAIGateway } from "../agent/models";
import { hostModels } from "./model";
import { mcpMode, mcpServersFrom } from "../mcp/config";
import { connectAuthorization, helloMcp } from "../mcp/connect";
import type { McpOptions } from "../mcp/tools";
import { workspaceFrom } from "./workspace";

type Storage = Parameters<typeof Harness.open>[0];
type Commit = Storage["commit"];

/** How `durable-harness` 0.0.2 stores a commit: one set of writes, answered with its sequence. */
interface SingleCommitStorage {
  commit(
    writes: Parameters<Commit>[0][number],
    context: Parameters<Commit>[2],
  ): Promise<unknown>;
}

/**
 * `durable-harness` 0.0.2 was built against the storage contract pi-durable
 * had before 1.5, which stores one commit per call. Since 1.5 a call carries
 * several commits and reports each as it becomes durable. This stores them
 * one after another, which is what the newer contract asks of a backend that
 * cannot batch. A commit that fails rejects, whatever the cause: the older
 * contract cannot tell a refused commit from a lost one, and rejecting is the
 * answer that claims nothing was stored.
 */
function batched(storage: SingleCommitStorage): Storage {
  const commit: Commit = async (batches, receive, context) => {
    let stored = 0;
    for (const writes of batches) {
      const seq = await storage.commit(writes, context);
      receive(stored, seq as Parameters<typeof receive>[1]);
      stored += 1;
    }
    return { kind: "stored", stored };
  };
  return new Proxy(storage as unknown as Storage, {
    get(target, property, receiver) {
      if (property === "commit") return commit;
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const env = {
  AGENT_MODEL: process.env.AGENT_MODEL,
  AGENT_FALLBACK_MODEL: process.env.AGENT_FALLBACK_MODEL,
  MCP_SERVERS: process.env.MCP_SERVERS,
  MCP_MODE: process.env.MCP_MODE,
};

/**
 * Read at each open: on Vercel the gateway credential is the deployment's OIDC
 * token, which is short-lived and arrives with the request being served.
 */
async function models() {
  return hostModels(
    [
      ...anthropicDirect(process.env.ANTHROPIC_API_KEY),
      ...vercelAIGateway(
        process.env.AI_GATEWAY_API_KEY ??
          (process.env.VERCEL ? await getVercelOidcToken() : undefined),
      ),
    ],
    env,
    "AI_GATEWAY_API_KEY, or deploy to Vercel",
  );
}

// The MCP server is the route beside the agent's, reached over the network as any other is.
const origin = process.env.VERCEL_URL
  ? `https://${process.env.VERCEL_URL}`
  : `http://localhost:${process.env.PORT ?? 3000}`;
// Vercel Authentication protects that address; the project's bypass secret, when it has one, passes it.
const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
const mode = mcpMode(env);
const mcp: McpOptions = {
  servers: mcpServersFrom(
    env,
    helloMcp(
      {
        HELLO_MCP_CONNECTOR: process.env.HELLO_MCP_CONNECTOR,
        MCP_URL: process.env.MCP_URL,
      },
      process.env.MCP_URL
        ? { url: process.env.MCP_URL }
        : {
            url: `${origin}/api/mcp`,
            ...(bypass
              ? { headers: { "x-vercel-protection-bypass": bypass } }
              : {}),
          },
    ),
    connectAuthorization,
  ),
  mode,
  // Scripts run on the Function's thread, so the bundle needs no worker file.
  sandbox:
    mode === "codemode"
      ? new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() })
      : undefined,
  delayMs: Number(process.env.TOOL_DELAY_MS ?? 0) || 0,
};

const workspace = workspaceFrom({
  WORKSPACE: process.env.WORKSPACE,
  SANDBOX_VM_SECONDS: process.env.SANDBOX_VM_SECONDS,
  SANDBOX_ALLOW: process.env.SANDBOX_ALLOW,
});

export const open = resumeWith(async (storage) =>
  openHarness(batched(storage as unknown as SingleCommitStorage), {
    models: await models(),
    mcp,
    workspace,
  }),
);
