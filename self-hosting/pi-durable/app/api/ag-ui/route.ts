import { EventType } from "@ag-ui/core";
import { acquireHarness } from "durable-harness/pi-durable";
import { serveAgUi, type AgUiAgent } from "@introspection-ai/recipes/ag-ui";
import { agentOn } from "../../../agent/agent";
import {
  claimSession,
  threadKey,
  Unauthorized,
  unauthorizedResponse,
  verifyRequest,
} from "../../../agent/identity";
import { open } from "../../../hosts/vercel";

const SESSION_PREFIX = "wrun_";
// A World names a session itself. A client that sends its own thread id is
// mapped to one here, in memory, which holds for one instance only: a
// deployment keeps this map in a store every instance reads, or has the client
// adopt the session id it is told below.
const sessions = new Map<string, string>();

const identityEnv = {
  AUTH_ISSUER: process.env.AUTH_ISSUER,
  AUTH_JWKS_URL: process.env.AUTH_JWKS_URL,
  AUTH_AUDIENCE: process.env.AUTH_AUDIENCE,
};

export async function POST(request: Request): Promise<Response> {
  try {
    return await run(request);
  } catch (error) {
    if (error instanceof Unauthorized) return unauthorizedResponse(error);
    throw error;
  }
}

async function run(request: Request): Promise<Response> {
  const principal = await verifyRequest(request, identityEnv);
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as { threadId?: unknown } | null;
  const threadId =
    typeof body?.threadId === "string" && body.threadId
      ? body.threadId
      : "default";
  // A session id reaches the session directly; claimSession below refuses one another user owns.
  const key = threadKey(principal, threadId);
  const known = threadId.startsWith(SESSION_PREFIX)
    ? threadId
    : sessions.get(key);
  const lease = await acquireHarness(known, open);
  const sessionId = lease.storage.sessionId;
  let started = false;
  try {
    if (principal) await claimSession(lease.harness, principal);
    sessions.set(key, sessionId);
    const agent = await agentOn(lease.harness);
    const leased: AgUiAgent = {
      async *run(input, signal) {
        started = true;
        try {
          // Sent as `threadId` on a later run, this reaches the session from any instance.
          yield {
            type: EventType.CUSTOM,
            name: "session",
            value: { sessionId },
          };
          yield* agent.run(input, signal);
        } finally {
          await lease.release();
        }
      },
    };
    return await serveAgUi(leased, request);
  } finally {
    // A request refused before its run starts never reaches the release above.
    if (!started) await lease.release();
  }
}
