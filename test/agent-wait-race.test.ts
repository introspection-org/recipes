/** A message that arrives as a wait's run settles is reported, not lost to the losing branch. */

import { describe, expect, it } from "vitest";
import {
  createAgentTool,
  type AgentRunController,
  type AgentRunSummary,
} from "../src/agents.js";
import { AgentInbox, type AgentRunMessage } from "../src/child/messages.js";

const run = (status: AgentRunSummary["status"]): AgentRunSummary => ({
  agent_run_id: "agent-run-1",
  invocation_name: "explorer",
  agent_name: "explorer",
  label: "a",
  prompt: "go",
  status,
  started_at: 0,
  last_activity_at: 1,
  ...(status === "running" ? {} : { completed_at: 1, output: "done" }),
});

const message: AgentRunMessage = {
  from: "b",
  fromId: "agent-run-2",
  text: "arrived as it settled",
  deliver: "steer",
};

function controller(
  wait: () => Promise<AgentRunSummary>,
  list: () => AgentRunSummary[] = () => [run("completed")],
): AgentRunController {
  return {
    list,
    get: () => run("completed"),
    start: async () => run("running"),
    wait,
    message: async () => run("running"),
    interrupt: async () => run("interrupted"),
    close: async () => run("completed"),
    shutdown: async () => {},
  };
}

describe("a message arriving as a wait settles", () => {
  it("comes back with the root's wait result", async () => {
    const inbox = new AgentInbox(async () => {});
    const tool = createAgentTool(
      controller(async () => run("completed")),
      new Map([["explorer", {}]]),
      { inbox },
    );
    const waiting = tool.execute(
      "w",
      { action: "wait", id: "agent-run-1" },
      undefined,
      undefined,
      {} as any,
    );
    // The run has settled and the message lands in the same tick.
    await inbox.deliver(message);
    const result = await waiting;
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("arrived as it settled");
    expect(inbox.needsTurn()).toBe(false);
  });
});
