/** A long wait on a batch leaves no listener behind on its signal, however often the batch wakes it. */

import { expect, it } from "vitest";
import type { AgentRunController, AgentRunSummary } from "../src/agents.js";
import { createAgentBatches } from "../src/batch/agent-batches.js";

it("keeps one abort listener for untilBlocked across many wakes, and removes it on exit", async () => {
  let onUpdate: ((summary: AgentRunSummary) => unknown) | undefined;
  const run = {
    agent_run_id: "agent-run-1",
    label: "a",
    status: "running",
  } as AgentRunSummary;
  const controller = {
    get: () => run,
    async start(input: { onUpdate?: typeof onUpdate }) {
      onUpdate = input.onUpdate;
      return run;
    },
  } as unknown as AgentRunController;
  const batches = createAgentBatches({
    controller,
    cwd: () => process.cwd(),
    async runBatch(options) {
      await options.controller.start({
        name: "explorer",
        prompt: "go",
        label: "a",
      });
      return new Promise(() => {});
    },
  });
  const { batch_id } = batches.start({
    name: "explorer",
    input: [{ custom_id: "a", prompt: "go" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const stop = new AbortController();
  let listeners = 0;
  const add = stop.signal.addEventListener.bind(stop.signal);
  const remove = stop.signal.removeEventListener.bind(stop.signal);
  stop.signal.addEventListener = ((...args: Parameters<typeof add>) => {
    listeners += 1;
    add(...args);
  }) as typeof add;
  stop.signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
    listeners -= 1;
    remove(...args);
  }) as typeof remove;
  const waiting = batches.untilBlocked(batch_id, stop.signal);
  for (let wake = 0; wake < 100; wake += 1) {
    await onUpdate?.(run);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(listeners).toBe(1);
  run.blocked = "down";
  await onUpdate?.(run);
  await waiting;
  expect(listeners).toBe(0);
});
