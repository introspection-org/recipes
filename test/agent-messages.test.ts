/**
 * `send_message` through the extension: a subagent's message ends the root's
 * wait whichever run it waits on, is steered into root when root is not
 * waiting, names the valid recipients when sent to nobody, and run labels are
 * unique per session.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createSendMessageTool } from "../src/child/messages.js";
import { createRecipesExtension } from "../src/pi-extension.js";
import {
  createMockExtensionAPI,
  type MockExtensionAPI,
} from "./helpers/mock-extension.js";
import { assertProperty, PROPERTY_TIMEOUT } from "./helpers/properties.js";

function extensionContext(cwd: string, idle: { now: boolean }) {
  return {
    cwd,
    hasUI: true,
    ui: { notify: vi.fn(), setWidget: vi.fn() },
    isIdle: () => idle.now,
    modelRegistry: {
      authStorage: {},
      find: vi.fn((provider: string, id: string) => ({ provider, id })),
    },
  } as any;
}

function writeRecipe(root: string) {
  const recipeDir = join(root, "recipe");
  mkdirSync(join(recipeDir, "defs"), { recursive: true });
  writeFileSync(
    join(recipeDir, "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      pi: { agents: ["defs/*.yaml"] },
    }),
  );
  writeFileSync(join(recipeDir, "SYSTEM.md"), "Base recipe prompt");
  const agent = (name: string, subagents: string[]) =>
    [
      `name: ${name}`,
      "model:",
      "  name: openai/gpt-4.1",
      "tools: []",
      "skills: []",
      subagents.length
        ? `subagents: [${subagents.join(", ")}]`
        : "subagents: []",
      "system_instructions:",
      "  mode: append",
      "  content: prompt",
      "",
    ].join("\n");
  writeFileSync(
    join(recipeDir, "defs", "main.yaml"),
    agent("main", ["explorer"]),
  );
  writeFileSync(
    join(recipeDir, "defs", "explorer.yaml"),
    agent("explorer", []),
  );
  return recipeDir;
}

/** Child runners that run until finished, recording their options and steers; `steer` can hold a steer open. */
function runnerPool(
  hooks: {
    steer?: (message: string) => Promise<void>;
    prompt?: (count: number) => Promise<void>;
  } = {},
) {
  const runs: Array<{
    prompted: number;
    followUps: string[];
    opts: any;
    finish: (output: string) => void;
    steers: string[];
  }> = [];
  const createChildAgentRunner = vi.fn((opts: any) => {
    let finish!: (output: string) => void;
    const done = new Promise<string>((resolve) => (finish = resolve));
    const steers: string[] = [];
    const followUps: string[] = [];
    const entry = { prompted: 0, opts, finish, steers, followUps };
    runs.push(entry);
    return {
      async start() {},
      async prompt() {
        entry.prompted += 1;
        await hooks.prompt?.(entry.prompted);
        return await done;
      },
      async steer(message: string) {
        await hooks.steer?.(message);
        steers.push(message);
      },
      async followUp(message: string) {
        followUps.push(message);
      },
      async cancel() {
        finish("cancelled");
      },
      async shutdown() {},
    };
  });
  return { createChildAgentRunner, runs };
}

async function session(
  root: string,
  hooks: Parameters<typeof runnerPool>[0] = {},
) {
  const pool = runnerPool(hooks);
  const projectDir = join(root, "project");
  mkdirSync(projectDir, { recursive: true });
  const pi = createMockExtensionAPI();
  pi.flagValues.set("recipe", writeRecipe(root));
  pi.flagValues.set("agent", "main");
  const idle = { now: true };
  const ctx = extensionContext(projectDir, idle);
  createRecipesExtension({
    createChildAgentRunner: pool.createChildAgentRunner as any,
  })(pi);
  await pi.emitExtensionEvent(
    { type: "session_start", reason: "startup" } as any,
    ctx,
  );
  return { pi, ctx, pool, idle };
}

function agentTool(pi: MockExtensionAPI) {
  const tool = pi.tools.get("agent");
  if (!tool) throw new Error("agent tool not registered");
  return tool;
}

async function start(pi: MockExtensionAPI, ctx: any, label: string) {
  return agentTool(pi).execute(
    `start-${label}`,
    { name: "explorer", prompt: `work as ${label}`, label },
    undefined,
    undefined,
    ctx,
  );
}

/** The `send_message` tool of the run the pool created `index`-th. */
function sendFrom(pool: ReturnType<typeof runnerPool>, index: number) {
  const { bus, id } = pool.runs[index]!.opts.messages;
  return createSendMessageTool(bus, id);
}

function text(result: any): string {
  return result.content.map((part: any) => part.text).join("");
}

function widgetLines(widget: unknown): string[] | undefined {
  if (typeof widget !== "function") return widget as string[] | undefined;
  return (widget() as { render(width: number): string[] }).render(1000);
}

describe("send_message", () => {
  it("ends the root's wait on run A with a message from run B", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      const a = await start(pi, ctx, "a");
      await start(pi, ctx, "b");
      const idA = a?.details?.agent?.agent_run_id as string;

      const waiting = agentTool(pi).execute(
        "wait-a",
        { action: "wait", id: idA },
        undefined,
        undefined,
        ctx,
      );
      const sent = await sendFrom(pool, 1).execute(
        "send",
        { to: "root", message: "night 1 scored 0 on a guard" },
        undefined,
        undefined,
        ctx,
      );
      expect(sent.isError).toBeUndefined();

      const result = await waiting;
      expect(text(result)).toContain('from="b"');
      expect(text(result)).toContain("night 1 scored 0 on a guard");
      expect(text(result)).toContain(`run ${idA}`);
      expect(text(result)).toContain("is still running");
      expect(
        pi.sentMessages.filter(
          (m) => m.message?.customType === "agent_run_message",
        ),
      ).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("starts a turn on an idle root, as a steer with triggerTurn", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      await start(pi, ctx, "a");

      await sendFrom(pool, 0).execute(
        "send",
        { to: "root", message: "half done" },
        undefined,
        undefined,
        ctx,
      );

      const steered = pi.sentMessages.filter(
        (m) => m.message?.customType === "agent_run_message",
      );
      expect(steered).toHaveLength(1);
      expect(steered[0]!.options).toEqual(
        expect.objectContaining({ triggerTurn: true, deliverAs: "steer" }),
      );
      expect(steered[0]!.message.content).toContain('from="a"');
      expect(steered[0]!.message.content).toContain("half done");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("steers a message to another running run", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      await start(pi, ctx, "a");
      await start(pi, ctx, "b");

      await sendFrom(pool, 1).execute(
        "send",
        { to: "a", message: "use the other bank" },
        undefined,
        undefined,
        ctx,
      );

      expect(pool.runs[0]!.steers).toHaveLength(1);
      expect(pool.runs[0]!.steers[0]).toContain('from="b"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes followUp through, to root and to another run", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      await start(pi, ctx, "a");
      await start(pi, ctx, "b");

      await sendFrom(pool, 1).execute(
        "send-root",
        { to: "root", message: "batch half done", deliver: "followUp" },
        undefined,
        undefined,
        ctx,
      );
      await sendFrom(pool, 1).execute(
        "send-a",
        { to: "a", message: "no rush", deliver: "followUp" },
        undefined,
        undefined,
        ctx,
      );

      const toRoot = pi.sentMessages.filter(
        (m) => m.message?.customType === "agent_run_message",
      );
      expect(toRoot[0]!.options).toEqual(
        expect.objectContaining({ triggerTurn: true, deliverAs: "followUp" }),
      );
      // A busy run holds a follow-up for its next wait or turn end.
      expect(pool.runs[0]!.followUps).toHaveLength(0);
      expect(pool.runs[0]!.steers).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("delivers a sibling's held follow-up ahead of root's later message to a running run", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      const a = (await start(pi, ctx, "a"))?.details?.agent?.agent_run_id;
      await start(pi, ctx, "b");
      await sendFrom(pool, 1).execute(
        "send-a",
        { to: "a", message: "the old plan", deliver: "followUp" },
        undefined,
        undefined,
        ctx,
      );
      await agentTool(pi).execute(
        "message-a",
        { action: "message", id: a, message: "the new plan" },
        undefined,
        undefined,
        ctx,
      );
      const steers = pool.runs[0]!.steers;
      expect(steers).toHaveLength(2);
      expect(steers[0]).toContain("the old plan");
      expect(steers[1]).toContain("the new plan");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shows a status on the sender's own line, reaching no one and ending no wait", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      const a = await start(pi, ctx, "a");
      await start(pi, ctx, "b");
      const idA = a?.details?.agent?.agent_run_id as string;
      let waited = false;
      const waiting = agentTool(pi)
        .execute(
          "wait-a",
          { action: "wait", id: idA },
          undefined,
          undefined,
          ctx,
        )
        .then((result: any) => {
          waited = true;
          return result;
        });

      const set = await sendFrom(pool, 1).execute(
        "status",
        { to: "root", message: "7/24 series done", deliver: "status" },
        undefined,
        undefined,
        ctx,
      );
      expect(set.isError).toBeUndefined();
      await vi.waitFor(
        () => {
          const lines = widgetLines(ctx.ui.setWidget.mock.calls.at(-1)?.[1]) as
            string[] | undefined;
          expect(lines?.find((line) => line.includes("(b)"))).toContain(
            "7/24 series done",
          );
        },
        { timeout: 3000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(waited).toBe(false);
      expect(
        pi.sentMessages.filter(
          (m) => m.message?.customType === "agent_run_message",
        ),
      ).toHaveLength(0);
      expect(pool.runs[0]!.steers).toHaveLength(0);
      expect(pool.runs[0]!.followUps).toHaveLength(0);

      pool.runs[0]!.finish("done");
      await waiting;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shows reported usage beside the run's own, each report replacing the last", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      await start(pi, ctx, "a");
      const send = sendFrom(pool, 0);
      const lineOfA = () =>
        (
          widgetLines(ctx.ui.setWidget.mock.calls.at(-1)?.[1]) as
            string[] | undefined
        )?.find((line) => line.includes("(a)"));

      await send.execute(
        "status-1",
        {
          to: "root",
          message: "1/24 series",
          deliver: "status",
          usage: { input: 1200, output: 40, cost: 0.5 },
        },
        undefined,
        undefined,
        ctx,
      );
      await vi.waitFor(
        () => expect(lineOfA()).toContain("reported ↑1.2k ↓40 $0.500 · "),
        { timeout: 3000 },
      );
      await send.execute(
        "status-2",
        {
          to: "root",
          message: "2/24 series",
          deliver: "status",
          usage: { input: 2_400_000, output: 80_000, cost: 3.1 },
        },
        undefined,
        undefined,
        ctx,
      );
      await vi.waitFor(
        () => {
          expect(lineOfA()).toContain("reported ↑2.4M ↓80k $3.100");
          expect(lineOfA()).toContain("2/24 series");
          expect(lineOfA()).not.toContain("$0.500");
        },
        { timeout: 3000 },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses usage with any delivery but status", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      await start(pi, ctx, "a");
      const refused = await sendFrom(pool, 0).execute(
        "steer-usage",
        { to: "root", message: "hi", usage: { input: 1, output: 1, cost: 0 } },
        undefined,
        undefined,
        ctx,
      );
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('usage goes with deliver "status" only');
      expect(
        pi.sentMessages.filter(
          (m) => m.message?.customType === "agent_run_message",
        ),
      ).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds a follow-up for a busy root and returns it with a later steer, in send order", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool, idle } = await session(root);
      const a = await start(pi, ctx, "a");
      await start(pi, ctx, "b");
      const idA = a?.details?.agent?.agent_run_id as string;
      // Root's turn is running: the follow-up must not go to Pi now.
      idle.now = false;
      await pi.emitExtensionEvent({ type: "agent_start" } as any, ctx);
      await sendFrom(pool, 1).execute(
        "follow",
        { to: "root", message: "count 2", deliver: "followUp" },
        undefined,
        undefined,
        ctx,
      );
      expect(
        pi.sentMessages.filter(
          (m) => m.message?.customType === "agent_run_message",
        ),
      ).toHaveLength(0);

      const waiting = agentTool(pi).execute(
        "wait-a",
        { action: "wait", id: idA },
        undefined,
        undefined,
        ctx,
      );
      await sendFrom(pool, 1).execute(
        "steer",
        { to: "root", message: "count 3" },
        undefined,
        undefined,
        ctx,
      );
      const result = text(await waiting);

      expect(result).toContain("in the order they were sent");
      expect(result.indexOf("count 2")).toBeGreaterThan(-1);
      expect(result.indexOf("count 2")).toBeLessThan(result.indexOf("count 3"));
      expect(
        pi.sentMessages.filter(
          (m) => m.message?.customType === "agent_run_message",
        ),
      ).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds a follow-up past agent_end until root is idle, then starts a turn with it", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool, idle } = await session(root);
      await start(pi, ctx, "a");
      idle.now = false;
      await sendFrom(pool, 0).execute(
        "send",
        { to: "root", message: "can wait", deliver: "followUp" },
        undefined,
        undefined,
        ctx,
      );
      const delivered = () =>
        pi.sentMessages.filter(
          (m) => m.message?.customType === "agent_run_message",
        );
      // Pi is still tearing the turn down when agent_end fires.
      await pi.emitExtensionEvent({ type: "agent_end" } as any, ctx);
      expect(delivered()).toHaveLength(0);
      idle.now = true;
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(delivered()).toHaveLength(1);
      expect(delivered()[0]!.options).toMatchObject({ triggerTurn: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sends a busy root's held follow-ups ahead of a newer steer, in send order", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool, idle } = await session(root);
      await start(pi, ctx, "a");
      idle.now = false;
      const send = (message: string, deliver: "steer" | "followUp") =>
        sendFrom(pool, 0).execute(
          "send",
          { to: "root", message, deliver },
          undefined,
          undefined,
          ctx,
        );
      await send("first", "followUp");
      await send("second", "steer");
      const delivered = pi.sentMessages
        .filter((m) => m.message?.customType === "agent_run_message")
        .map((m) => [m.message.details.text, m.options.deliverAs]);
      expect(delivered).toEqual([
        ["first", "steer"],
        ["second", "steer"],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("starts one turn when two callers resume the same finished run at once", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      const a = (await start(pi, ctx, "a"))?.details?.agent?.agent_run_id;
      pool.runs[0]!.finish("done");
      const tool = agentTool(pi);
      await tool.execute(
        "wait",
        { action: "wait", id: a },
        undefined,
        undefined,
        ctx,
      );
      const resume = (message: string) =>
        tool.execute(
          "message",
          { action: "message", id: a, message },
          undefined,
          undefined,
          ctx,
        );
      await Promise.all([resume("again"), resume("and this")]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pool.runs[0]!.prompted).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("waits for a resumed run's new turn when the wait comes with the resume", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    let release!: () => void;
    const resumed = new Promise<void>((resolve) => (release = resolve));
    try {
      const { pi, ctx, pool } = await session(root, {
        prompt: async (count) => {
          if (count > 1) await resumed;
        },
      });
      const a = (await start(pi, ctx, "a"))?.details?.agent?.agent_run_id;
      pool.runs[0]!.finish("done");
      const tool = agentTool(pi);
      await tool.execute(
        "wait",
        { action: "wait", id: a },
        undefined,
        undefined,
        ctx,
      );
      void tool.execute(
        "message",
        { action: "message", id: a, message: "again" },
        undefined,
        undefined,
        ctx,
      );
      const waited = tool.execute(
        "wait",
        { action: "wait", id: a },
        undefined,
        undefined,
        ctx,
      );
      const first = await Promise.race([
        waited.then(() => "returned"),
        new Promise((resolve) =>
          setTimeout(() => resolve("still waiting"), 50),
        ),
      ]);
      expect(first).toBe("still waiting");
      release();
      await waited;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("hands a closing run nothing after it has shut down", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    try {
      const { pi, ctx, pool } = await session(root, {
        steer: async () => {
          if (!first) return;
          first = false;
          await held;
        },
      });
      const a = (await start(pi, ctx, "a"))?.details?.agent?.agent_run_id;
      await start(pi, ctx, "b");
      const shutdownAt: number[] = [];
      const steeredAt: number[] = [];
      let tick = 0;
      const runner = pool.createChildAgentRunner.mock.results[0]!.value;
      const shutdown = runner.shutdown;
      runner.shutdown = async () => {
        shutdownAt.push(++tick);
        await shutdown();
      };
      const steer = runner.steer;
      runner.steer = async (message: string) => {
        await steer(message);
        steeredAt.push(++tick);
      };
      const send = (message: string) =>
        sendFrom(pool, 1).execute(
          "send",
          { to: "a", message },
          undefined,
          undefined,
          ctx,
        );
      const one = send("one");
      const two = send("two");
      await new Promise((resolve) => setTimeout(resolve, 5));
      const closed = agentTool(pi).execute(
        "close",
        { action: "close", id: a },
        undefined,
        undefined,
        ctx,
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      release();
      await Promise.all([one, two, closed]);
      expect(shutdownAt).toHaveLength(1);
      expect(steeredAt.every((at) => at < shutdownAt[0]!)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it(
    "delivers a sibling's held follow-up ahead of root's later message, whatever order the steers resolve in",
    async () => {
      await assertProperty(
        "parent-message-vs-held-follow-up",
        fc.asyncProperty(fc.scheduler(), async (s) => {
          const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
          try {
            const steer = s.scheduleFunction(async (_message: string) => {});
            const { pi, ctx, pool } = await session(root, { steer });
            const a = (await start(pi, ctx, "a"))?.details?.agent?.agent_run_id;
            await start(pi, ctx, "b");
            const held = sendFrom(pool, 1).execute(
              "send-a",
              { to: "a", message: "the old plan", deliver: "followUp" },
              undefined,
              undefined,
              ctx,
            );
            const told = agentTool(pi).execute(
              "message-a",
              { action: "message", id: a, message: "the new plan" },
              undefined,
              undefined,
              ctx,
            );
            await s.waitFor(Promise.all([held, told]));
            const steers = pool.runs[0]!.steers;
            expect(
              steers.findIndex((m) => m.includes("the old plan")),
            ).toBeLessThan(steers.findIndex((m) => m.includes("the new plan")));
            expect(
              steers.filter((m) => m.includes("the old plan")),
            ).toHaveLength(1);
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        }),
      );
    },
    PROPERTY_TIMEOUT,
  );

  it("names the valid recipients for an unknown one or the sender itself", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      await start(pi, ctx, "a");
      await start(pi, ctx, "b");

      const unknown = await sendFrom(pool, 0).execute(
        "send",
        { to: "nobody", message: "hi" },
        undefined,
        undefined,
        ctx,
      );
      expect(unknown.isError).toBe(true);
      expect(text(unknown)).toBe(
        'No agent "nobody". You can message: root, b.',
      );

      const self = await sendFrom(pool, 0).execute(
        "send",
        { to: "a", message: "hi" },
        undefined,
        undefined,
        ctx,
      );
      expect(self.isError).toBe(true);
      expect(text(self)).toContain("You cannot message yourself");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a label already in use in the session", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx, pool } = await session(root);
      await start(pi, ctx, "a");

      const again = await start(pi, ctx, "a");
      expect(again?.isError).toBe(true);
      expect(text(again)).toContain('An agent named "a" is already running');
      expect(pool.runs).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a label that reads as a run id, so a name never stands for another run", async () => {
    const root = mkdtempSync(join(tmpdir(), "recipe-messages-"));
    try {
      const { pi, ctx } = await session(root);
      const first = await start(pi, ctx, "a");
      const id = first?.details?.agent?.agent_run_id as string;

      const shadow = await start(pi, ctx, id);
      expect(shadow?.isError).toBe(true);
      expect(text(shadow)).toContain("reads as a run id");
      const future = await start(pi, ctx, "agent-run-99");
      expect(future?.isError).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
