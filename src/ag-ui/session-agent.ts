import type { AGUIEvent, Message } from "@ag-ui/core";
import { readAgUiTurn } from "./input.js";
import { AgUiRunError, type AgUiAgent } from "./serve.js";
import { AgUiRunTranslator, type PiSessionEventLike } from "./translator.js";

/** The part of a Pi `AgentSession` a run drives. */
export interface AgUiPiSession {
  readonly isStreaming: boolean;
  readonly messages: readonly unknown[];
  subscribe(listener: (event: PiSessionEventLike) => void): () => void;
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
}

export interface SessionAgUiAgentOptions {
  /**
   * Load a conversation the caller holds into a session that has none. A
   * stock client resends its whole history on every run, so a host whose
   * session does not outlive the request needs this; a host that keeps the
   * session never sees it called after the first run.
   */
  loadHistory?: (messages: Message[]) => Promise<void>;
}

/** Events pushed from a callback, read as an async iterable that ends or fails once. */
class EventQueue implements AsyncIterable<AGUIEvent> {
  private readonly events: AGUIEvent[] = [];
  private settled: { error?: unknown } | null = null;
  private wake: (() => void) | null = null;

  push(events: AGUIEvent[]): void {
    this.events.push(...events);
    this.wake?.();
  }

  end(error?: unknown): void {
    this.settled ??= error === undefined ? {} : { error };
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<AGUIEvent> {
    for (;;) {
      while (this.events.length > 0) yield this.events.shift() as AGUIEvent;
      if (this.settled) {
        if ("error" in this.settled) throw this.settled.error;
        return;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }
}

/**
 * Serve a live Pi session as an AG-UI agent: each run prompts the session
 * with the caller's new user text and reports the turn as it happens.
 *
 * A session holds one conversation, so a host maps a thread to a session
 * before it gets here. Interrupts are not surfaced: a run that carries
 * `resume` or tool results is refused, and a tool that would pause the run
 * should be left to ask in the reply instead.
 */
export function createSessionAgUiAgent(
  session: AgUiPiSession,
  options: SessionAgUiAgentOptions = {},
): AgUiAgent {
  return {
    async *run(input, signal) {
      const turn = readAgUiTurn(input);
      if (session.isStreaming) {
        throw new AgUiRunError("busy", "The agent is already running a turn");
      }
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
      if (session.messages.length === 0 && turn.history.length > 0) {
        if (!options.loadHistory) {
          throw new AgUiRunError(
            "history_unsupported",
            "This agent holds no conversation for the thread and cannot load one",
          );
        }
        await options.loadHistory(turn.history);
        // A listener added to a signal that has already fired never runs.
        if (signal.aborted) return;
      }

      const translator = new AgUiRunTranslator(input.threadId, input.runId);
      const queue = new EventQueue();
      const unsubscribe = session.subscribe((event) =>
        queue.push(translator.translate(event)),
      );
      const abort = (): void => {
        session.abort().catch((error: unknown) => queue.end(error));
      };
      signal.addEventListener("abort", abort, { once: true });
      session.prompt(turn.prompt).then(
        () => queue.end(),
        (error: unknown) => queue.end(error),
      );
      try {
        yield* queue;
        yield* translator.finish(signal.aborted);
      } finally {
        signal.removeEventListener("abort", abort);
        unsubscribe();
      }
    },
  };
}
