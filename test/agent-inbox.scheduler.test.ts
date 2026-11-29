/**
 * The interleavings Codex found one at a time, under every order fast-check's
 * scheduler picks for the awaited hand-offs: a session taking a message, a run
 * closing, a slot coming free. Each checks what the spec does: send order,
 * exactly once, and a stopped batch starting nothing.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentInbox, type AgentRunMessage } from "../src/child/messages.js";
import { oneSlotController, startRows } from "./helpers/one-slot.js";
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
            const fleet = oneSlotController({
              wrap: (f) => s.scheduleFunction(f),
            });
            const labels = Array.from(
              { length: rows },
              (_, i) => `row-${i + 1}`,
            );
            const { batches, batch_id } = startRows(fleet.controller, labels);
            await new Promise((resolve) => setTimeout(resolve, 0));
            const stopping = batches.stopNow(batch_id, 0);
            // The active row finishes while the stop is under way.
            const finished = fleet.freeSlot();
            await s.waitFor(Promise.all([stopping, finished]));
            expect(fleet.startedLate).toEqual([]);
          },
        ),
      );
    },
    PROPERTY_TIMEOUT,
  );
});
