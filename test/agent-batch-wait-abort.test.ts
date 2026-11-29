/** A batch wait ends at once under an aborted signal, and hands back the follow-ups held for it. */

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
import { AgentInbox } from "../src/child/messages.js";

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
  untilBlocked: () => new Promise(() => {}),
  messageBlocked: async () => [],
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

describe("a batch wait's end", () => {
  it("hands back the follow-ups held for busy root, in send order", async () => {
    const sent: string[] = [];
    const inbox = new AgentInbox(async (batch) => {
      sent.push(...batch.map((message) => message.text));
    });
    for (const text of ["first", "second"])
      await inbox.deliver({
        from: "a",
        fromId: "agent-run-1",
        text,
        deliver: "followUp",
      });
    const done = { ...summary, running: 0 };
    const tool = createAgentTool(controller, new Map([["explorer", {}]]), {
      batches: { ...batches, settled: async () => done },
      inbox,
    });
    const result = await tool.execute(
      "w",
      { action: "wait", id: summary.batch_id },
      undefined,
      undefined,
      {} as any,
    );
    const text =
      result.content[0]!.type === "text" ? result.content[0]!.text : "";
    expect(text).toMatch(/Messages while you waited[\s\S]*first[\s\S]*second/);
    expect(inbox.needsTurn()).toBe(false);
    expect(sent).toEqual([]);
  });
});
