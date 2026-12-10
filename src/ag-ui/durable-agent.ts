import { EventType, type AGUIEvent } from "@ag-ui/core";
import { readAgUiTurn } from "./input.js";
import { AgUiRunError, type AgUiAgent } from "./serve.js";

type Fields = Record<string, unknown>;

/** A watch over a durable conversation: its current view, and each later one. */
export interface DurableWatchLike {
  readonly value: unknown;
  start(listener: (call: unknown) => Promise<void>): void;
  stop(): Promise<unknown>;
}

export interface DurableSubmissionLike {
  readonly id?: unknown;
  wait(context: unknown): Promise<unknown>;
  /** Withdraws a submission still queued; answers `already_placed` once its run has started. */
  abort?(context: never): Promise<unknown>;
}

/**
 * The part of a `pi-durable` conversation a run drives, read structurally so
 * this module needs no dependency on it. `context` is whatever the harness
 * takes with every call.
 */
export interface DurableConversationLike {
  watch(context: never): Promise<DurableWatchLike>;
  submit(
    input: { type: "input"; content: string; requestId: string },
    context: never,
  ): Promise<DurableSubmissionLike>;
  abort(context: never): Promise<unknown>;
}

export interface DurableAgUiAgentOptions {
  /** The context every harness call runs under. */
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

type Settled = { outcome: unknown } | { error: unknown };

function record(value: unknown): Fields | null {
  return typeof value === "object" && value !== null ? (value as Fields) : null;
}

function list(value: unknown): Fields[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const fields = record(item);
    return fields ? [fields] : [];
  });
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return list(content)
    .map((part) => (part.type === "text" ? text(part.text) : ""))
    .join("");
}

/** A watch call's view. Recent harness versions tag each call with a kind; earlier ones pass the view itself. */
function viewOf(call: unknown): Fields | null {
  const fields = record(call);
  if (!fields || !("kind" in fields)) return fields;
  return fields.kind === "value" ? record(fields.value) : null;
}

function liveOf(view: Fields): Fields {
  return record(record(view.docs)?.["pi.live"]) ?? {};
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
  advance(message: unknown): AGUIEvent[] {
    const events: AGUIEvent[] = [];
    list(record(message)?.content).forEach((block, index) => {
      if (block.type !== "thinking" && block.type !== "text") return;
      const kind = block.type === "text" ? "text" : "reasoning";
      const whole = text(kind === "text" ? block.text : block.thinking);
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
          : { type: EventType.REASONING_MESSAGE_CONTENT, messageId: id, delta },
      );
      this.reported[index] = whole.length;
    });
    return events;
  }

  /** The committed response: the rest of its text, then its tool calls, whole. */
  commit(message: unknown): AGUIEvent[] {
    const events = [...this.advance(message), ...this.close()];
    for (const block of list(record(message)?.content)) {
      const toolCallId = text(block.id);
      if (
        block.type !== "toolCall" ||
        !toolCallId ||
        this.toolCalls.has(toolCallId)
      ) {
        continue;
      }
      this.toolCalls.add(toolCallId);
      events.push(
        {
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName: text(block.name) || "tool",
          ...(this.textId ? { parentMessageId: this.textId } : {}),
        },
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId,
          delta: JSON.stringify(block.arguments ?? {}),
        },
        { type: EventType.TOOL_CALL_END, toolCallId },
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

/**
 * Turns successive views of a durable conversation into one run's AG-UI
 * events.
 *
 * A durable harness emits no agent events: everything a client needs is
 * committed state. Each view carries the partial reply, the running tools and
 * the committed entries, and the reporter yields what a view adds to what it
 * has already reported. Entries at or before `after` belong to earlier runs,
 * and with a `submissionId`, a view counts only while it shows that
 * submission's run: a conversation can be running another one.
 */
export class DurableRunReporter {
  private readonly seenEntries = new Set<unknown>();
  private readonly responses = new Map<unknown, ResponseReporter>();
  private readonly toolOutput = new Map<string, string>();
  private reportedAny = false;

  constructor(
    private readonly runId: string,
    private after: number,
    private readonly submissionId?: unknown,
  ) {}

  /** True once any view has produced an event. */
  get reported(): boolean {
    return this.reportedAny;
  }

  report(view: unknown): AGUIEvent[] {
    const fields = record(view);
    if (!fields) return [];
    const live = liveOf(fields);
    const run = record(live.run);
    if (!this.isOwn(run)) return [];
    // A run that waited behind another starts after that one's entries.
    if (typeof run?.first === "number" && run.first > this.after) {
      this.after = run.first;
    }
    const events = this.entries(fields, Number.POSITIVE_INFINITY);
    const generating = record(live.generation)?.message;
    const taskId = run?.taskId;
    if (generating && taskId !== undefined) {
      events.push(...this.response(taskId).advance(generating));
    }
    for (const tool of list(live.tools)) {
      const toolCallId = text(tool.callId);
      const output = tool.output;
      if (
        !toolCallId ||
        typeof output !== "string" ||
        this.toolOutput.get(toolCallId) === output
      ) {
        continue;
      }
      this.toolOutput.set(toolCallId, output);
      events.push({
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: `${this.runId}:activity:tool:${toolCallId}`,
        activityType: "tool_call_progress",
        replace: true,
        content: {
          toolCallId,
          toolName: text(tool.name) || null,
          output: { text: output },
        },
      });
    }
    if (events.length > 0) this.reportedAny = true;
    return events;
  }

  /**
   * What a settled run committed that no view has reported yet: its entries
   * after `entry`, up to its `answer`, whatever the conversation runs now.
   */
  settle(view: unknown, entry: number, answer: number): AGUIEvent[] {
    const fields = record(view);
    if (!fields) return [];
    if (entry > this.after) this.after = entry;
    const events = this.entries(fields, answer);
    if (events.length > 0) this.reportedAny = true;
    return events;
  }

  private isOwn(run: Fields | null): boolean {
    if (this.submissionId === undefined) return true;
    // A harness that does not list a run's inputs gives no way to tell runs apart.
    if (!run) return false;
    return !Array.isArray(run.inputs) || run.inputs.includes(this.submissionId);
  }

  private entries(fields: Fields, upTo: number): AGUIEvent[] {
    const events: AGUIEvent[] = [];
    for (const entry of list(fields.entries)) {
      const id = entry.id;
      if (typeof id !== "number" || id <= this.after || id > upTo) continue;
      if (this.seenEntries.has(id)) continue;
      this.seenEntries.add(id);
      const message = record(list(entry.model)[0]);
      if (entry.kind === "pi.assistant") {
        events.push(...this.response(entry.byTaskId).commit(message));
      } else if (entry.kind === "pi.tool-result" && message) {
        events.push({
          type: EventType.TOOL_CALL_RESULT,
          messageId: `${this.runId}:result:${id}`,
          toolCallId: text(message.toolCallId),
          content: contentText(message.content),
          role: "tool",
        });
      }
    }
    return events;
  }

  /** Closes whatever a run that ended without committing left open. */
  finish(): AGUIEvent[] {
    return [...this.responses.values()].flatMap((reporter) => reporter.close());
  }

  private response(taskId: unknown): ResponseReporter {
    let reporter = this.responses.get(taskId);
    if (!reporter) {
      reporter = new ResponseReporter(`${this.runId}:${String(taskId)}`);
      this.responses.set(taskId, reporter);
    }
    return reporter;
  }
}

/** The newest entry a view holds: everything up to it predates a run submitted now. */
function newestEntryId(view: unknown): number {
  const ids = list(record(view)?.entries).flatMap((entry) =>
    typeof entry.id === "number" ? [entry.id] : [],
  );
  return ids.length > 0 ? Math.max(...ids) : 0;
}

/**
 * The entry a submission's run started from, when `view` shows that run in
 * flight: a retried request has joined it, and reads it from its start.
 */
function joinedRunStart(view: unknown, submissionId: unknown): number | null {
  const run = record(liveOf(record(view) ?? {}).run);
  if (!run || !Array.isArray(run.inputs)) return null;
  if (submissionId === undefined || !run.inputs.includes(submissionId)) {
    return null;
  }
  return typeof run.first === "number" ? run.first : null;
}

/**
 * Serve a durable conversation as an AG-UI agent.
 *
 * The AG-UI `runId` is the submission's request id, so a request retried with
 * the same `runId` joins the run it started instead of starting another: it
 * reads the run from its beginning while it is in flight, and the whole run
 * once it has finished. The conversation holds its own history, so only the
 * caller's new user text is read.
 */
export function createDurableAgUiAgent(
  conversation: DurableConversationLike,
  options: DurableAgUiAgentOptions,
): AgUiAgent {
  const context = options.context as never;
  return {
    async *run(input, signal) {
      const turn = readAgUiTurn(input);
      if (turn.resume.length > 0 || turn.toolResults.length > 0) {
        throw new AgUiRunError(
          "unsupported_input",
          "This agent does not resume interrupts or take tool results",
        );
      }
      if (!turn.prompt) {
        throw new AgUiRunError(
          "empty_input",
          "The run carries no new user message",
        );
      }

      const watch = await conversation.watch(context);
      const before = watch.value;
      // Views that arrive before the submission says which run this request reads.
      const early: Fields[] = [];
      const pending: AGUIEvent[] = [];
      let reporter: DurableRunReporter | null = null;
      // Written from callbacks, so read through an object the compiler does not narrow.
      const state: {
        settled: Settled | null;
        /** The stop a disconnect started, its failure kept as a value so a rejection is never left unobserved. */
        stopping: Promise<{ error: unknown } | null> | null;
      } = { settled: null, stopping: null };
      let wake: (() => void) | null = null;
      const notify = (): void => wake?.();
      watch.start((call) => {
        const view = viewOf(call);
        if (view) {
          if (reporter) pending.push(...reporter.report(view));
          else early.push(view);
          notify();
        }
        return Promise.resolve();
      });
      let submission: DurableSubmissionLike | null = null;
      // Stops this request's turn and nothing else: a queued turn is
      // withdrawn, and only one already running takes the conversation with it.
      const stop = async (turn: DurableSubmissionLike): Promise<void> => {
        const withdrawn = await turn.abort?.(context);
        if (withdrawn !== "aborted" && withdrawn !== "settled") {
          await conversation.abort(context);
        }
      };
      const disconnected = (): void => {
        // Until the turn is submitted there is nothing of this run to stop;
        // a disconnect that lands during submission is handled once it resolves.
        if (options.onDisconnect === "abort" && submission) {
          state.stopping = stop(submission).then(
            () => null,
            (error: unknown) => ({ error }),
          );
        }
        state.settled ??= { outcome: { status: "detached" } };
        notify();
      };
      signal.addEventListener("abort", disconnected, { once: true });
      // The connection can close while the watch opens, before the listener exists.
      if (signal.aborted) disconnected();
      try {
        await options.beforeSubmit?.();
        // A caller that asked for a disconnect to stop the run, and has already left, gets no run.
        if (signal.aborted && options.onDisconnect === "abort") return;
        const turnSubmission = await conversation.submit(
          { type: "input", content: turn.prompt, requestId: input.runId },
          context,
        );
        if (signal.aborted && options.onDisconnect === "abort") {
          await stop(turnSubmission);
          return;
        }
        submission = turnSubmission;
        reporter = new DurableRunReporter(
          input.runId,
          joinedRunStart(before, turnSubmission.id) ?? newestEntryId(before),
          turnSubmission.id,
        );
        for (const view of early) pending.push(...reporter.report(view));
        turnSubmission.wait(context).then(
          (outcome) => {
            state.settled ??= { outcome };
            notify();
          },
          (error: unknown) => {
            state.settled ??= { error };
            notify();
          },
        );
        for (;;) {
          while (pending.length > 0) yield pending.shift() as AGUIEvent;
          if (state.settled) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
        // Awaited before the run ends: a host may release the conversation as soon as it does.
        const stopFailure = await state.stopping;
        if (stopFailure) throw stopFailure.error;
        const settled: Settled = state.settled;
        if ("error" in settled) throw settled.error;
        const outcome = record(settled.outcome) ?? {};
        // The commit that settles a run can reach the waiter before the watch's listener.
        yield* reporter.report(watch.value);
        if (
          outcome.status === "done" &&
          typeof outcome.entry === "number" &&
          typeof outcome.answer === "number"
        ) {
          // A request retried after its run finished has seen none of it, and
          // reads it back whole, from a reporter that starts at the run's entry.
          const settling = reporter.reported
            ? reporter
            : new DurableRunReporter(input.runId, outcome.entry);
          yield* settling.settle(watch.value, outcome.entry, outcome.answer);
        }
        yield* reporter.finish();
        if (outcome.status === "unanswered") {
          throw new AgUiRunError(
            "unanswered",
            // `detail` says why, such as the model's own error.
            [text(outcome.reason), text(outcome.detail)]
              .filter(Boolean)
              .join(": ") || "The run ended without an answer",
          );
        }
      } finally {
        signal.removeEventListener("abort", disconnected);
        await watch.stop();
      }
    },
  };
}
