/**
 * An AG-UI source over a pi-durable conversation.
 *
 * pi-durable does not emit agent events: everything a client needs is
 * committed state, read through a watch. Each watch call carries the partial
 * assistant message, the running tools and the newly committed entries; this
 * source diffs them against what it has already reported and yields the
 * difference as AG-UI events.
 */
import { EventType, type AGUIEvent } from "@ag-ui/core";
import {
  AgUiRunError,
  readAgUiTurn,
  type AgUiAgent,
} from "@introspection-ai/recipes/ag-ui";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pi-durable views are read structurally, across its versions
type Fields = Record<string, any>;

/** The part of a pi-durable `Conversation` a run drives, with its Chord context. */
export interface DurableConversation {
  watch(context: unknown): Promise<{
    value: Fields;
    start(listener: (call: Fields) => void | Promise<void>): void;
    stop(): Promise<unknown>;
  }>;
  submit(
    input: Fields,
    context: unknown,
  ): Promise<{ wait(context: unknown): Promise<Fields> }>;
  abort(context: unknown): Promise<unknown>;
}

export interface DurableAgUiAgentOptions {
  /** The Chord context every call runs under, such as `BACKGROUND_CONTEXT`. */
  context: unknown;
  /**
   * What a closed connection means. A durable run outlives its listener, so
   * the default lets it finish; `abort` stops it, as a stock client's stop
   * button expects.
   */
  onDisconnect?: "detach" | "abort";
  /**
   * Runs before the turn is submitted. A host that can be evicted arms its
   * wake-up here, since work must never start without one.
   */
  beforeSubmit?: () => Promise<void>;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part?.type === "text" ? String(part.text ?? "") : ""))
    .join("");
}

/** Reports one model response as it grows from a partial into its committed entry. */
class ResponseReporter {
  /** Characters already reported per content block, by block index. */
  private readonly reported: number[] = [];
  private readonly toolCalls = new Set<string>();
  private open: { kind: "text" | "reasoning"; id: string } | null = null;
  private textId: string | null = null;

  constructor(private readonly idPrefix: string) {}

  /** Events for what `message` adds to what was already reported. */
  advance(message: Fields | undefined): AGUIEvent[] {
    const events: AGUIEvent[] = [];
    const blocks: Fields[] = Array.isArray(message?.content)
      ? message.content
      : [];
    blocks.forEach((block, index) => {
      if (block.type === "thinking" || block.type === "text") {
        const kind = block.type === "text" ? "text" : "reasoning";
        const whole = String(
          block.type === "text" ? (block.text ?? "") : (block.thinking ?? ""),
        );
        const delta = whole.slice(this.reported[index] ?? 0);
        if (!delta) return;
        const id = `${this.idPrefix}:${kind}:${index}`;
        if (this.open?.id !== id) {
          events.push(...this.close());
          this.open = { kind, id };
          if (kind === "text") {
            this.textId = id;
            events.push({
              type: EventType.TEXT_MESSAGE_START,
              messageId: id,
              role: "assistant",
            });
          } else {
            events.push(
              { type: EventType.REASONING_START, messageId: id },
              {
                type: EventType.REASONING_MESSAGE_START,
                messageId: id,
                role: "reasoning",
              },
            );
          }
        }
        events.push(
          kind === "text"
            ? { type: EventType.TEXT_MESSAGE_CONTENT, messageId: id, delta }
            : {
                type: EventType.REASONING_MESSAGE_CONTENT,
                messageId: id,
                delta,
              },
        );
        this.reported[index] = whole.length;
      }
    });
    return events;
  }

  /** The committed response: the rest of its text, then its tool calls, whole. */
  commit(message: Fields | undefined): AGUIEvent[] {
    const events = [...this.advance(message), ...this.close()];
    const blocks: Fields[] = Array.isArray(message?.content)
      ? message.content
      : [];
    for (const block of blocks) {
      if (block.type !== "toolCall" || this.toolCalls.has(block.id)) continue;
      this.toolCalls.add(block.id);
      events.push(
        {
          type: EventType.TOOL_CALL_START,
          toolCallId: block.id,
          toolCallName: block.name,
          ...(this.textId ? { parentMessageId: this.textId } : {}),
        },
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: block.id,
          delta: JSON.stringify(block.arguments ?? {}),
        },
        { type: EventType.TOOL_CALL_END, toolCallId: block.id },
      );
    }
    return events;
  }

  close(): AGUIEvent[] {
    if (!this.open) return [];
    const { kind, id } = this.open;
    this.open = null;
    return kind === "text"
      ? [{ type: EventType.TEXT_MESSAGE_END, messageId: id }]
      : [
          { type: EventType.REASONING_MESSAGE_END, messageId: id },
          { type: EventType.REASONING_END, messageId: id },
        ];
  }
}

/** Turns successive views of a conversation into the AG-UI events of one run. */
export class DurableRunReporter {
  private readonly seenEntries = new Set<number>();
  private readonly responses = new Map<number, ResponseReporter>();
  private readonly toolOutput = new Map<string, string>();

  constructor(
    private readonly runId: string,
    initial: Fields,
  ) {
    for (const entry of initial.entries ?? []) this.seenEntries.add(entry.id);
  }

  private response(taskId: number): ResponseReporter {
    let reporter = this.responses.get(taskId);
    if (!reporter) {
      reporter = new ResponseReporter(`${this.runId}:${taskId}`);
      this.responses.set(taskId, reporter);
    }
    return reporter;
  }

  report(view: Fields): AGUIEvent[] {
    const events: AGUIEvent[] = [];
    for (const entry of view.entries ?? []) {
      if (this.seenEntries.has(entry.id)) continue;
      this.seenEntries.add(entry.id);
      const message = entry.model?.[0];
      if (entry.kind === "pi.assistant") {
        events.push(...this.response(entry.byTaskId).commit(message));
      } else if (entry.kind === "pi.tool-result") {
        events.push({
          type: EventType.TOOL_CALL_RESULT,
          messageId: `${this.runId}:result:${entry.id}`,
          toolCallId: message.toolCallId,
          content: textOf(message.content),
          role: "tool",
        });
      }
    }
    const live: Fields = view.docs?.["pi.live"] ?? {};
    if (live.generation?.message && typeof live.run?.taskId === "number") {
      events.push(
        ...this.response(live.run.taskId).advance(live.generation.message),
      );
    }
    for (const tool of live.tools ?? []) {
      if (
        typeof tool.output !== "string" ||
        this.toolOutput.get(tool.callId) === tool.output
      )
        continue;
      this.toolOutput.set(tool.callId, tool.output);
      events.push({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: `${this.runId}:activity:tool:${tool.callId}`,
        activityType: "tool_call_progress",
        replace: true,
        content: {
          toolCallId: tool.callId,
          toolName: tool.name,
          output: { text: tool.output },
        },
      });
    }
    return events;
  }

  /** Closes whatever a run that ended without committing left open. */
  finish(): AGUIEvent[] {
    return [...this.responses.values()].flatMap((reporter) => reporter.close());
  }
}

export function createDurableAgUiAgent(
  conversation: DurableConversation,
  options: DurableAgUiAgentOptions,
): AgUiAgent {
  const { context } = options;
  return {
    async *run(input, signal) {
      const turn = readAgUiTurn(input);
      if (turn.resume.length > 0 || turn.toolResults.length > 0) {
        throw new AgUiRunError(
          "unsupported_input",
          "This agent does not resume interrupts or take tool results",
        );
      }
      if (!turn.prompt)
        throw new AgUiRunError(
          "empty_input",
          "The run carries no new user message",
        );

      const watch = await conversation.watch(context);
      const reporter = new DurableRunReporter(input.runId, watch.value);
      const pending: AGUIEvent[] = [];
      let wake: (() => void) | null = null;
      let settled: Fields | { error: unknown } | null = null;
      const notify = (): void => wake?.();
      watch.start((call) => {
        // pi-durable 1.5 and later tag each call with a kind; earlier ones pass the view itself.
        const view =
          "kind" in call ? (call.kind === "value" ? call.value : null) : call;
        if (!view) return;
        pending.push(...reporter.report(view));
        notify();
      });
      const abort = (): void => {
        if (options.onDisconnect === "abort") void conversation.abort(context);
        settled ??= { status: "detached" };
        notify();
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        await options.beforeSubmit?.();
        // The AG-UI run id is the request id, so a retried POST joins the same submission.
        const submission = await conversation.submit(
          { type: "input", content: turn.prompt, requestId: input.runId },
          context,
        );
        submission.wait(context).then(
          (result) => {
            settled ??= result;
            notify();
          },
          (error: unknown) => {
            settled ??= { error };
            notify();
          },
        );
        for (;;) {
          while (pending.length > 0) yield pending.shift() as AGUIEvent;
          if (settled) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
        // The commit that settles a run can reach the waiter before the watch's listener.
        yield* reporter.report(watch.value);
        yield* reporter.finish();
        const outcome = settled as Fields;
        if ("error" in outcome) throw outcome.error;
        if (outcome.status === "unanswered") {
          throw new AgUiRunError(
            "unanswered",
            String(outcome.reason ?? "The run ended without an answer"),
          );
        }
      } finally {
        signal.removeEventListener("abort", abort);
        await watch.stop();
      }
    },
  };
}
