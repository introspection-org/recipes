/** Stopping a batch takes every row queued for a session slot out of the queue before awaiting any close. */

import { describe, expect, it } from "vitest";
import type { AgentRunController, AgentRunSummary } from "../src/agents.js";
import { createAgentBatches } from "../src/batch/agent-batches.js";

/** A controller with one session slot, queuing later starts, as Pi's does. */
function oneSlotController() {
  const runs = new Map<string, AgentRunSummary>();
  const queue: string[] = [];
  const startedLate: string[] = [];
  let releaseClose!: () => void;
  const closing = new Promise<void>((resolve) => (releaseClose = resolve));
  const summary = (id: string, label: string): AgentRunSummary => ({
    agent_run_id: id,
    invocation_name: "explorer",
    agent_name: "explorer",
    label,
    prompt: label,
    status: "running",
    started_at: 0,
    last_activity_at: 0,
  });
  const controller: AgentRunController = {
    list: () => [...runs.values()],
    get: (id) => runs.get(id) ?? null,
    async start(input) {
      const id = `agent-run-${runs.size + 1}`;
      const run = summary(id, input.label!);
      if (runs.size > 0) {
        run.queued = true;
        queue.push(id);
      }
      runs.set(id, run);
      return run;
    },
    wait: async (id) => runs.get(id)!,
    message: async (id) => runs.get(id)!,
    interrupt: async (id) => runs.get(id)!,
    async close(id) {
      const run = runs.get(id)!;
      const index = queue.indexOf(id);
      if (index >= 0) queue.splice(index, 1);
      run.queued = false;
      run.status = "interrupted";
      await closing;
      return run;
    },
    shutdown: async () => {},
  };
  /** The active row finishes, and its slot goes to the next queued row. */
  const freeSlot = () => {
    const next = queue.shift();
    if (!next) return;
    runs.get(next)!.queued = false;
    startedLate.push(next);
  };
  return { controller, freeSlot, releaseClose, startedLate };
}

describe("a stopping batch", () => {
  it("starts no queued row when an active row finishes while the first queued close is pending", async () => {
    const fleet = oneSlotController();
    const batches = createAgentBatches({
      controller: fleet.controller,
      cwd: () => process.cwd(),
      async runBatch(options) {
        for (const label of ["row-1", "row-2", "row-3"])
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
      input: [
        { custom_id: "row-1", prompt: "a" },
        { custom_id: "row-2", prompt: "b" },
        { custom_id: "row-3", prompt: "c" },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const stopping = batches.stopNow(batch_id, 0);
    fleet.freeSlot();
    fleet.releaseClose();
    await stopping;
    expect(fleet.startedLate).toEqual([]);
  });
});
