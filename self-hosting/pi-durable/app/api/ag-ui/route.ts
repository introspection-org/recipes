import { EventType } from "@ag-ui/core";
import { acquireHarness } from "durable-harness/pi-durable";
import { serveAgUi, type AgUiAgent } from "@introspection-ai/recipes/ag-ui";
import { agentOn } from "../../../agent/agent";
import { open } from "../../../hosts/vercel";

const SESSION_PREFIX = "wrun_";
// A World names a session itself. A client that sends its own thread id is
// mapped to one here, in memory, which holds for one instance only: a
// deployment keeps this map in a store every instance reads, or has the client
// adopt the session id it is told below.
const sessions = new Map<string, string>();

export async function POST(request: Request): Promise<Response> {
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as { threadId?: unknown } | null;
  const threadId =
    typeof body?.threadId === "string" && body.threadId
      ? body.threadId
      : "default";
  const known = threadId.startsWith(SESSION_PREFIX)
    ? threadId
    : sessions.get(threadId);
  const lease = await acquireHarness(known, open);
  const sessionId = lease.storage.sessionId;
  sessions.set(threadId, sessionId);
  let started = false;
  try {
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
