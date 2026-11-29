/**
 * The interleavings Codex found one at a time, under every order fast-check's
 * scheduler picks for the awaited hand-offs: a session taking a message, a run
 * closing, a slot coming free. Each checks what the spec does: send order,
 * exactly once, and a stopped batch starting nothing.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentRunController, AgentRunSummary } from "../src/agents.js";
import { createAgentBatches } from "../src/batch/agent-batches.js";
import { AgentInbox, type AgentRunMessage } from "../src/child/messages.js";
import { assertProperty, PROPERTY_TIMEOUT } from "./helpers/properties.js";

const message = (
  text: string,
  deliver: AgentRunMessage["deliver"],
): AgentRunMessage => ({
  from: "b",
  fromId: "agent-run-2",
  text,
  deliver,
});

/** An inbox over a session whose every hand-off the scheduler resolves; `busy` for the inbox that asks. */
function scheduledInbox(
  s: fc.Scheduler,
  received: string[],
  busy: { now: boolean },
) {
  const take = s.scheduleFunction(async (texts: string[]) => {
    received.push(...texts);
  });
  // Today's inbox hands one message; an earlier one took a `busy` callback instead of options.
  const send = async (handed: AgentRunMessage | readonly AgentRunMessage[]) =>
    take(
      (Array.isArray(handed) ? handed : [handed]).map(
        (m: AgentRunMessage) => m.text,
      ),
    );
  const explicit = "turnEnded" in AgentInbox.prototype;
  const Inbox = AgentInbox as unknown as new (
    send: unknown,
    options: unknown,
  ) => AgentInbox;
  return {
    inbox: explicit ? new Inbox(send, {}) : new Inbox(send, () => busy.now),
    explicit,
  };
}

describe("held follow-ups and a later steer, under every resolution order", () => {
  it(
    "reach the session in send order when root's turn ends and it flushes",
    async () => {
      await assertProperty(
        "inbox-flush-vs-deliver",
        fc.asyncProperty(
          fc.scheduler(),
          fc.integer({ min: 1, max: 4 }),
          async (s, held) => {
            const received: string[] = [];
            const busy = { now: true };
            const { inbox, explicit } = scheduledInbox(s, received, busy);
            const sent = Array.from({ length: held }, (_, i) => `f${i}`);
            for (const text of sent)
              await inbox.deliver(message(text, "followUp"));
            busy.now = false;
            if (explicit)
              await (
                inbox as unknown as { turnEnded(): Promise<unknown> }
              ).turnEnded();
            const flushed = (
              inbox as unknown as {
                flush(wake?: () => Promise<void>): Promise<void>;
              }
            ).flush(async () => {});
            const steered = inbox.deliver(message("steer", "steer"));
            await s.waitFor(Promise.all([flushed, steered]));
            expect(received).toEqual([...sent, "steer"]);
          },
        ),
      );
    },
    PROPERTY_TIMEOUT,
  );
});

/** A controller with one session slot, queuing later starts, its closes and slot hand-overs scheduled. */
function oneSlot(s: fc.Scheduler) {
  const runs = new Map<string, AgentRunSummary>();
  const queue: string[] = [];
  const startedAfterStop: string[] = [];
  let stopping = false;
  const freeSlot = () => {
    const next = queue.shift();
    if (!next) return;
    runs.get(next)!.queued = false;
    if (stopping) startedAfterStop.push(next);
  };
  const controller: AgentRunController = {
    list: () => [...runs.values()],
    get: (id) => runs.get(id) ?? null,
    async start(input) {
      const id = `agent-run-${runs.size + 1}`;
      const run: AgentRunSummary = {
        agent_run_id: id,
        invocation_name: "explorer",
        agent_name: "explorer",
        label: input.label!,
        prompt: input.prompt,
        status: "running",
        started_at: 0,
        last_activity_at: 0,
        ...(runs.size > 0 ? { queued: true } : {}),
      };
      if (run.queued) queue.push(id);
      runs.set(id, run);
      return run;
    },
    wait: async (id) => runs.get(id)!,
    message: s.scheduleFunction(async (id: string) => runs.get(id)!),
    interrupt: async (id) => runs.get(id)!,
    close: s.scheduleFunction(async (id: string) => {
      const run = runs.get(id)!;
      const index = queue.indexOf(id);
      if (index >= 0) queue.splice(index, 1);
      run.queued = false;
      run.status = "interrupted";
      return run;
    }),
    shutdown: async () => {},
  };
  return {
    controller,
    freeSlot: s.scheduleFunction(async () => freeSlot()),
    startedAfterStop,
    stop: () => (stopping = true),
  };
}

describe("a batch stopping while a row finishes", () => {
  it(
    "starts none of its queued rows, whatever order the closes and the freed slot resolve in",
    async () => {
      await assertProperty(
        "batch-stop-vs-row-finish",
        fc.asyncProperty(
          fc.scheduler(),
          fc.integer({ min: 2, max: 4 }),
          async (s, rows) => {
            const fleet = oneSlot(s);
            const labels = Array.from(
              { length: rows },
              (_, i) => `row-${i + 1}`,
            );
            const batches = createAgentBatches({
              controller: fleet.controller,
              cwd: () => process.cwd(),
              async runBatch(options) {
                for (const label of labels)
                  await options.controller.start({
                    name: options.agent,
                    prompt: label,
                    label,
                  });
                await new Promise<void>((resolve) =>
                  options.cancel?.addEventListener("abort", () => resolve(), {
                    once: true,
                  }),
                );
                return {
                  completed: 0,
                  failed: 0,
                  already_completed: 0,
                  not_started: 0,
                  stopped: true,
                  results: [],
                } as any;
              },
            });
            const { batch_id } = batches.start({
              name: "explorer",
              input: labels.map((custom_id) => ({
                custom_id,
                prompt: custom_id,
              })),
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            fleet.stop();
            const stopping = batches.stopNow(batch_id, 0);
            // The active row finishes while the stop is under way.
            const finished = fleet.freeSlot();
            await s.waitFor(Promise.all([stopping, finished]));
            expect(fleet.startedAfterStop).toEqual([]);
          },
        ),
      );
    },
    PROPERTY_TIMEOUT,
  );
});
