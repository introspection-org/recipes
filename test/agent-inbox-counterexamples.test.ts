/**
 * The paths specs/agents/README.md lists as counterexamples, each over a session
 * that behaves as Pi's does (A1-A6 in specs/agents/Runtime.tla): a queued steer is
 * read between model calls or when the next run starts, and never otherwise.
 */

import { describe, expect, it } from "vitest";
import {
  createAgentTool,
  createDelegatedRuns,
  type AgentRunController,
  type AgentRunSummary,
} from "../src/agents.js";
import {
  AgentInbox,
  renderAgentMessage,
  type AgentRunMessage,
} from "../src/child/messages.js";

/** A Pi-like session: what it was handed waits in its queue until it is read. */
function piSession() {
  const queue: string[] = [];
  const read: string[] = [];
  return {
    queue,
    read,
    // Each version of the inbox hands one message, or several, to its send.
    send: async (handed: AgentRunMessage | readonly AgentRunMessage[]) => {
      for (const message of Array.isArray(handed) ? handed : [handed])
        queue.push(renderAgentMessage(message));
    },
    view: {
      unread: () => queue.length > 0,
      takeBack: () => queue.splice(0),
    },
    /** A run starts: the model reads its prompt, then what is queued. */
    runStart(prompt: string) {
      read.push(prompt, ...queue.splice(0));
    },
  };
}

const steer = (text: string): AgentRunMessage => ({
  from: "b",
  fromId: "agent-run-2",
  text,
  deliver: "steer",
});
const followUp = (text: string): AgentRunMessage => ({
  ...steer(text),
  deliver: "followUp",
});

const noRuns = {
  list: () => [],
  get: () => null,
} as unknown as AgentRunController;

describe("a steer reaching a child after Pi's last steering poll", () => {
  it("is read in a turn of its own instead of being lost when the child finishes", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send);
    (inbox as { attach?: (view: unknown) => void }).attach?.(pi.view);
    const delegated = createDelegatedRuns(inbox);
    let turns = 0;
    await delegated.run({ agentRuns: noRuns }, "plan", async (input) => {
      pi.runStart(input);
      // The turn's last poll has passed when this steer is handed over.
      if (++turns === 1) await inbox.deliver(steer("late news"));
    });
    expect(pi.read.join("\n")).toContain("late news");
    expect(pi.queue).toEqual([]);
  });
});

/** A run that keeps running until its wait is aborted. */
function runningRun() {
  const run: AgentRunSummary = {
    agent_run_id: "agent-run-1",
    invocation_name: "explorer",
    agent_name: "explorer",
    label: "r",
    prompt: "p",
    status: "running",
    started_at: 0,
    last_activity_at: 0,
  };
  const controller = {
    list: () => [run],
    get: () => run,
    wait: (_id: string, signal?: AbortSignal) =>
      new Promise((resolve) =>
        signal?.addEventListener("abort", () => resolve(run)),
      ),
  } as unknown as AgentRunController;
  return { run, controller };
}

describe("a wait while the session still has a handed steer to read", () => {
  it("reports no newer message ahead of it: the newer one is queued behind", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send);
    (inbox as { attach?: (view: unknown) => void }).attach?.(pi.view);
    await inbox.deliver(steer("older"));
    const { run, controller } = runningRun();
    const tool = createAgentTool(controller, new Map([["explorer", {}]]), {
      inbox,
    });
    const waiting = tool.execute(
      "w",
      { action: "wait", id: run.agent_run_id },
      undefined,
      undefined,
      {} as any,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await inbox.deliver(followUp("newer"));
    const result = await waiting;
    const text = (result.content[0] as { text: string }).text;
    // Pi reads the queue after the tool call, so a wait result would come first.
    expect(text).not.toContain("newer");
    expect(
      pi.queue.map((m) =>
        m.includes("older") ? "older" : m.includes("newer") ? "newer" : m,
      ),
    ).toEqual(["older", "newer"]);
  });
});

describe("two waits at once (parallel tool calls)", () => {
  it("each end with a message of their own, and none is left for the session", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send);
    (inbox as { attach?: (view: unknown) => void }).attach?.(pi.view);
    const { run, controller } = runningRun();
    const tool = createAgentTool(controller, new Map([["explorer", {}]]), {
      inbox,
    });
    const wait = () =>
      tool.execute(
        "w",
        { action: "wait", id: run.agent_run_id },
        undefined,
        undefined,
        {} as any,
      );
    const first = wait();
    const second = wait();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await inbox.deliver(steer("one"));
    await inbox.deliver(steer("two"));
    const ended = await Promise.race([
      Promise.all([first, second]).then((results) =>
        results.map((result) => (result.content[0] as { text: string }).text),
      ),
      new Promise<"still waiting">((resolve) =>
        setTimeout(() => resolve("still waiting"), 500),
      ),
    ]);
    expect(ended).not.toBe("still waiting");
    expect((ended as string[]).join("\n")).toContain("one");
    expect((ended as string[]).join("\n")).toContain("two");
    expect(pi.queue).toEqual([]);
  });
});

describe("parallel waits behind an unread steer, ending in reverse order", () => {
  it("queue what they took behind it in send order", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send);
    (inbox as { attach?: (view: unknown) => void }).attach?.(pi.view);
    await inbox.deliver(steer("older"));
    const first = inbox.waitStarted();
    const second = inbox.waitStarted();
    await inbox.deliver(followUp("A"));
    await inbox.deliver(followUp("B"));
    expect(await second.end()).toEqual([]);
    expect(await first.end()).toEqual([]);
    expect(pi.queue.map((rendered) => rendered.split("\n")[1])).toEqual([
      "older",
      "A",
      "B",
    ]);
  });
});

describe("a wait on a run the controller cannot find", () => {
  it("keeps the follow-ups held while it waited", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send);
    (inbox as { attach?: (view: unknown) => void }).attach?.(pi.view);
    await inbox.deliver(followUp("held"));
    const controller = {
      list: () => [],
      get: () => null,
      wait: async () => {
        throw new Error("Unknown agent run: agent-run-9");
      },
    } as unknown as AgentRunController;
    const tool = createAgentTool(controller, new Map([["explorer", {}]]), {
      inbox,
    });
    await tool.execute(
      "w",
      { action: "wait", id: "agent-run-9" },
      undefined,
      undefined,
      {} as any,
    );
    expect(inbox.needsTurn()).toBe(true);
  });
});

describe("a wait that fails as a steer arrives", () => {
  it("keeps the follow-up it held ahead of the steer", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send);
    (inbox as { attach?: (view: unknown) => void }).attach?.(pi.view);
    await inbox.deliver(followUp("A"));
    const controller = {
      list: () => [],
      get: () => null,
      wait: async () => {
        throw new Error("Unknown agent run: agent-run-9");
      },
    } as unknown as AgentRunController;
    const tool = createAgentTool(controller, new Map([["explorer", {}]]), {
      inbox,
    });
    const waited = tool.execute(
      "w",
      { action: "wait", id: "agent-run-9" },
      undefined,
      undefined,
      {} as any,
    );
    // B arrives the moment the failed wait has taken A, if it ever does.
    for (let tick = 0; tick < 50 && inbox.holding() > 0; tick++)
      await Promise.resolve();
    const steered = inbox.deliver(steer("B"));
    await Promise.all([waited, steered]);
    expect(pi.queue.map((rendered) => rendered.split("\n")[1])).toEqual([
      "A",
      "B",
    ]);
  });
});

describe("a failed wait beside a wait that succeeds", () => {
  it("leaves the other wait's result in send order", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send);
    (inbox as { attach?: (view: unknown) => void }).attach?.(pi.view);
    const failing = inbox.waitStarted();
    const succeeding = inbox.waitStarted();
    await inbox.deliver(followUp("A"));
    await inbox.deliver(followUp("B"));
    await (failing.end as (options?: { keep?: boolean }) => Promise<unknown>)({
      keep: true,
    });
    expect((await succeeding.end()).map(({ text }) => text)).toEqual([
      "A",
      "B",
    ]);
  });
});

describe("a steer handed between a turn opening and a stop", () => {
  it("is held behind the older messages the turn opened with", async () => {
    const pi = piSession();
    const inbox = new AgentInbox(pi.send, { phase: "idle" });
    inbox.attach(pi.view);
    await inbox.deliver(followUp("first"));
    const opening = await inbox.turnStarted();
    await inbox.deliver(steer("second"));
    const held = await inbox.turnEnded(opening);
    expect(held.map((message) => message.text)).toEqual(["first", "second"]);
    expect(pi.queue).toEqual([]);
  });
});
