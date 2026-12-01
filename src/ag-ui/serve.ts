import { EventType, type AGUIEvent, type RunAgentInput } from "@ag-ui/core";
import { parseRunAgentInput } from "./input.js";

/**
 * Whatever runs a turn and reports it as AG-UI events: a live Pi session, a
 * durable harness, a remote agent. `serveAgUi` owns the HTTP exchange and the
 * run's opening and closing events, so a source yields only what happens in
 * between and may end by returning, throwing, or yielding its own terminal event.
 */
export interface AgUiAgent {
  run(input: RunAgentInput, signal: AbortSignal): AsyncIterable<AGUIEvent>;
}

/** A failure the client is told about by `code`, where a plain error carries only its message. */
export class AgUiRunError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgUiRunError";
  }
}

export interface ServeAgUiOptions {
  /**
   * Send a `CUSTOM` event named `heartbeat` this often while the run is quiet.
   * Off when omitted: a host whose platform keeps an idle response open, or
   * bills for the time it stays open, has no use for one.
   */
  heartbeatMs?: number;
  /**
   * What a closed connection means. `abort` (the default) stops the run, which
   * is all a stock client can ask for. `detach` lets it finish unobserved, for
   * a host that can show the result some other way.
   */
  onDisconnect?: "abort" | "detach";
}

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
};

function isTerminal(event: AGUIEvent): boolean {
  return (
    event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR
  );
}

function refusal(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Answer one AG-UI HTTP run: a `RunAgentInput` body in, the run's events out
 * as server-sent events. Built on the Fetch API alone, so the same handler
 * mounts in a Node server, a serverless function or an edge worker.
 */
export async function serveAgUi(
  agent: AgUiAgent,
  request: Request,
  options: ServeAgUiOptions = {},
): Promise<Response> {
  if (request.method !== "POST") return refusal(405, "method must be POST");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refusal(400, "body must be JSON");
  }
  const parsed = parseRunAgentInput(body);
  if (!parsed.ok) return refusal(422, parsed.error);
  const input = parsed.input;

  const encoder = new TextEncoder();
  const run = new AbortController();
  let open = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Set by the run's terminal event: a source may still be cleaning up
      // after it, and nothing it does then, nor a heartbeat, may follow it.
      let ended = false;
      const send = (event: AGUIEvent): void => {
        if (!open || ended) return;
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
        );
        if (isTerminal(event)) {
          ended = true;
          if (heartbeat !== undefined) clearInterval(heartbeat);
        }
      };
      const close = (): void => {
        if (heartbeat !== undefined) clearInterval(heartbeat);
        if (!open) return;
        open = false;
        controller.close();
      };

      send({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      });
      if (options.heartbeatMs !== undefined) {
        heartbeat = setInterval(
          () =>
            send({
              type: EventType.CUSTOM,
              name: "heartbeat",
              value: { runId: input.runId },
            }),
          options.heartbeatMs,
        );
      }

      void (async () => {
        try {
          for await (const event of agent.run(input, run.signal)) {
            if (event.type === EventType.RUN_STARTED) continue;
            send(event);
            if (isTerminal(event)) return;
          }
          send({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
        } catch (error) {
          send({
            type: EventType.RUN_ERROR,
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof AgUiRunError ? { code: error.code } : {}),
          });
        } finally {
          close();
        }
      })();
    },
    cancel() {
      open = false;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (options.onDisconnect !== "detach") run.abort();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
