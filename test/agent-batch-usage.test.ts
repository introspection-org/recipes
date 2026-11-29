/** A batch keeps the usage of rows the controller dropped when it closed them. */

import { expect, it } from "vitest";
import type { AgentRunController, AgentRunSummary } from "../src/agents.js";
import { createAgentBatches } from "../src/batch/agent-batches.js";
import type { BatchOutcome } from "../src/batch/index.js";

it("counts a closed row's usage, with what it reported, once the batch forgets it", async () => {
  const runs = new Map<string, AgentRunSummary>();
  const summary = (id: string, cost: number): AgentRunSummary =>
    ({
      agent_run_id: id,
      invocation_name: "explorer",
      agent_name: "explorer",
      label: id,
      prompt: "go",
      status: "completed",
      started_at: 0,
      completed_at: 1,
      last_activity_at: 1,
      usage: {
        input_tokens: 100,
        output_tokens: 10,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: cost,
      },
      reported_usage: { input_tokens: 1_000, output_tokens: 50, cost_usd: 0.5 },
    }) as AgentRunSummary;
  const controller = {
    list: () => [...runs.values()],
    get: (id: string) => runs.get(id) ?? null,
    async start(input: { label?: string }) {
      const run = summary(input.label ?? "a", 0.25);
      runs.set(run.agent_run_id, run);
      return run;
    },
    // As the Pi controller does: closing a run drops it.
    async close(id: string) {
      const run = runs.get(id)!;
      runs.delete(id);
      return run;
    },
    forget: (id: string) => void runs.delete(id),
  } as unknown as AgentRunController;
  const batches = createAgentBatches({
    controller,
    cwd: () => process.cwd(),
    async runBatch(options) {
      const run = await options.controller.start({
        name: "explorer",
        prompt: "go",
        label: "a",
      } as never);
      await options.controller.close(run.agent_run_id);
      options.controller.forget?.(run.agent_run_id);
      return {
        completed: 1,
        failed: 0,
        already_completed: 0,
        not_started: 0,
        stopped: false,
        results: [],
      } as unknown as BatchOutcome;
    },
  });
  const started = batches.start({
    name: "explorer",
    input: [{ custom_id: "a", prompt: "go" }],
    directory: "/tmp/agent-batch-usage-test",
  });
  const done = await batches.settled(started.batch_id);
  expect(done.usage).toEqual({
    input_tokens: 1_100,
    output_tokens: 60,
    cost_usd: 0.75,
  });
});
