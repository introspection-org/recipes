/** A batch wait under an already-aborted signal returns at once, with or without an inbox. */

import { describe, expect, it } from "vitest";
import {
  createAgentTool,
  type AgentRunController,
  type AgentRunSummary,
} from "../src/agents.js";
import type {
  AgentBatches,
  AgentBatchSummary,
} from "../src/batch/agent-batches.js";

const summary: AgentBatchSummary = {
  batch_id: "batch-1",
  agent: "explorer",
  rows: 1,
  running: 1,
  queued: 0,
  results_path: "/tmp/results.jsonl",
};

const unused = async (): Promise<AgentRunSummary> => {
  throw new Error("not called");
};

const controller: AgentRunController = {
  list: () => [],
  get: () => null,
  start: unused,
  wait: unused,
  message: unused,
  interrupt: unused,
  close: unused,
  shutdown: async () => {},
};

const batches: AgentBatches = {
  start: () => summary,
  has: (id) => id === summary.batch_id,
  summary: () => summary,
  settled: () => new Promise(() => {}),
  stop: () => summary,
  stopNow: () => new Promise(() => {}),
  stopAll: async () => {},
};

describe("a batch wait under an aborted signal", () => {
  it("stops waiting at once when the host supplies no inbox", async () => {
    const tool = createAgentTool(controller, new Map([["explorer", {}]]), {
      batches,
    });
    const signal = AbortSignal.abort();
    const result = await Promise.race([
      tool.execute(
        "w",
        { action: "wait", id: summary.batch_id },
        signal,
        undefined,
        {} as any,
      ),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 500)),
    ]);
    expect(result).not.toBe("hung");
  });
});
