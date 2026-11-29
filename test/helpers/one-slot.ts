/** A controller with one session slot that queues later starts, as Pi's does, and a batch of rows over it. */

import type { AgentRunController, AgentRunSummary } from "../../src/agents.js";
import { createAgentBatches } from "../../src/batch/agent-batches.js";

type Async<A extends unknown[], R> = (...args: A) => Promise<R>;

/**
 * `wrap` lets a test choose when each close, message and freed slot resolves
 * (fast-check's scheduler); `afterClose` holds every close open until it resolves.
 */
export function oneSlotController(
  options: {
    wrap?: <A extends unknown[], R>(f: Async<A, R>) => Async<A, R>;
    afterClose?: () => Promise<void>;
  } = {},
) {
  const wrap = options.wrap ?? (<A extends unknown[], R>(f: Async<A, R>) => f);
  const runs = new Map<string, AgentRunSummary>();
  const queue: string[] = [];
  const startedLate: string[] = [];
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
    message: wrap(async (id: string) => runs.get(id)!),
    interrupt: async (id) => runs.get(id)!,
    close: wrap(async (id: string) => {
      const run = runs.get(id)!;
      const index = queue.indexOf(id);
      if (index >= 0) queue.splice(index, 1);
      run.queued = false;
      run.status = "interrupted";
      await options.afterClose?.();
      return run;
    }),
    shutdown: async () => {},
  };
  /** The active row finishes, and its slot goes to the next queued row. */
  const freeSlot = wrap(async () => {
    const next = queue.shift();
    if (!next) return;
    runs.get(next)!.queued = false;
    startedLate.push(next);
  });
  return { controller, freeSlot, startedLate };
}

/** A batch of `labels` over `controller`, each row started at once, ending when cancelled. */
export function startRows(controller: AgentRunController, labels: string[]) {
  const batches = createAgentBatches({
    controller,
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
      } as never;
    },
  });
  const { batch_id } = batches.start({
    name: "explorer",
    input: labels.map((custom_id) => ({ custom_id, prompt: custom_id })),
  });
  return { batches, batch_id };
}
