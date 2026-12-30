/** The agent tool's batch action: one ordinary subagent run per row, run by runBatch. */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRecipesExtension } from "../src/pi-extension.js";
import {
  createMockExtensionAPI,
  type MockExtensionAPI,
} from "./helpers/mock-extension.js";

function extensionContext(cwd: string) {
  return {
    cwd,
    hasUI: true,
    ui: { notify: vi.fn(), setWidget: vi.fn() },
    modelRegistry: {
      find: vi.fn((provider: string, id: string) => ({ provider, id })),
    },
  } as any;
}

function writeRecipe(root: string) {
  const recipeDir = join(root, "recipe");
  mkdirSync(join(recipeDir, "defs"), { recursive: true });
  writeFileSync(
    join(recipeDir, "package.json"),
    `${JSON.stringify(
      {
        name: "demo",
        version: "1.0.0",
        pi: { agents: ["defs/*.yaml"] },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(recipeDir, "SYSTEM.md"), "Base recipe prompt");
  writeFileSync(
    join(recipeDir, "defs", "main.yaml"),
    [
      "name: main",
      "model:",
      "  name: openai/gpt-4.1",
      "  thinking_level: low",
      "tools:",
      "  - read",
      "skills: []",
      "subagents:",
      "  - explorer",
      "system_instructions:",
      "  mode: append",
      "  content: Agent-specific prompt",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(recipeDir, "defs", "explorer.yaml"),
    [
      "name: explorer",
      "model:",
      "  name: openai/gpt-4.1",
      "  thinking_level: low",
      "tools: []",
      "skills: []",
      "subagents: []",
      "system_instructions:",
      "  mode: append",
      "  content: Explorer prompt",
      "",
    ].join("\n"),
  );
  return recipeDir;
}

/** Runners that answer after a short wait, tracking how many run at once; `onStart` can act as the row. */
function runners(onStart?: (opts: any) => Promise<void>) {
  const live = { now: 0, max: 0, created: 0 };
  const createChildAgentRunner = vi.fn((opts: any) => {
    live.created += 1;
    return {
      async start() {},
      async prompt() {
        live.now += 1;
        live.max = Math.max(live.max, live.now);
        await onStart?.(opts);
        await new Promise((resolve) => setTimeout(resolve, 20));
        live.now -= 1;
        return "answer";
      },
      async steer() {},
      async followUp() {},
      async cancel() {},
      async shutdown() {},
    };
  });
  return { createChildAgentRunner, live };
}

async function startSession(
  createChildAgentRunner: (opts?: any) => any,
  root: string,
): Promise<{ pi: MockExtensionAPI; ctx: any; projectDir: string }> {
  const recipeDir = writeRecipe(root);
  const projectDir = join(root, "project");
  mkdirSync(projectDir, { recursive: true });
  const pi = createMockExtensionAPI();
  pi.flagValues.set("recipe", recipeDir);
  pi.flagValues.set("agent", "main");
  const ctx = extensionContext(projectDir);
  createRecipesExtension({
    createChildAgentRunner: createChildAgentRunner as any,
    subagentConcurrency: 4,
  })(pi);
  await pi.emitExtensionEvent(
    { type: "session_start", reason: "startup" } as any,
    ctx,
  );
  return { pi, ctx, projectDir };
}

const call = (pi: MockExtensionAPI, ctx: any, params: object) =>
  pi.tools.get("agent")!.execute("call", params, undefined, undefined, ctx);

const rows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    custom_id: `row-${i}`,
    prompt: `count to ${i}`,
  }));

describe("agent batch", () => {
  it("runs each row as a labelled session run, at most `concurrency` at once, and writes one result per row", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      // Rows stay running until the status check has seen them; else a fast batch finishes first.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fleet = runners(() => gate);
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(6),
        concurrency: 2,
      });
      const batch = started?.details?.batch;
      expect(batch.rows).toBe(6);
      let labels: string[] = [];
      await vi.waitFor(async () => {
        const running = await call(pi, ctx, { action: "status" });
        labels = (running?.details?.agents ?? []).map(
          (run: { label: string }) => run.label,
        );
        expect(labels.length).toBeGreaterThan(0);
      });
      expect(labels.every((label: string) => /^row-\d$/.test(label))).toBe(
        true,
      );
      release();
      const done = await call(pi, ctx, { action: "wait", id: batch.batch_id });
      expect(done?.details?.batch.outcome.completed).toBe(6);
      expect(fleet.live.max).toBe(2);
      expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(6);
      const lines = readFileSync(batch.results_path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines.map((line) => line.custom_id).sort()).toEqual(
        rows(6).map((row) => row.custom_id),
      );

      // The same batch again skips the rows that succeeded.
      const again = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(6),
      });
      const redone = await call(pi, ctx, {
        action: "wait",
        id: again?.details?.batch.batch_id,
      });
      expect(redone?.details?.batch.outcome.already_completed).toBe(6);
      expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(6);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends the batch wait when a row steers root", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fleet = runners(async (opts) => {
        if (opts.messages) {
          await opts.messages.bus.send(opts.messages.id, "root", "row says hi");
        }
        await gate;
      });
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(1),
      });
      const waited = await call(pi, ctx, {
        action: "wait",
        id: started?.details?.batch.batch_id,
      });
      expect((waited?.content[0] as { text: string }).text).toContain(
        "row says hi",
      );
      expect((waited?.content[0] as { text: string }).text).toContain(
        "is still running",
      );
      release();
      await call(pi, ctx, {
        action: "wait",
        id: started?.details?.batch.batch_id,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a malformed row before any row starts", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = runners();
      const { pi, ctx, projectDir } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      writeFileSync(
        join(projectDir, "rows.jsonl"),
        '{"custom_id":"a","prompt":"go"}\n{"custom_id":"a","prompt":"again"}\n',
      );
      const refused = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: "@rows.jsonl",
      });
      expect(refused?.isError).toBe(true);
      expect((refused?.content[0] as { text: string }).text).toContain(
        "repeats custom_id a",
      );
      const noPrompt = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: [{ custom_id: "b" }],
      });
      expect(noPrompt?.isError).toBe(true);
      expect(fleet.createChildAgentRunner).not.toHaveBeenCalled();
      expect(existsSync(join(projectDir, ".pi", "agents", "batches"))).toBe(
        false,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves an ordinary run started later under a row's label announcing its completion", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = runners();
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(1),
      });
      await call(pi, ctx, {
        action: "wait",
        id: started?.details?.batch.batch_id,
      });
      const notices = () =>
        pi.sentMessages.filter(
          (m) => m.message?.customType === "recipe-agent-completions",
        );
      expect(notices()).toHaveLength(0);

      await call(pi, ctx, {
        name: "explorer",
        prompt: "again",
        label: "row-0",
      });
      await vi.waitFor(() => expect(notices()).toHaveLength(1), {
        timeout: 3000,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("starts no more rows once the session shuts down", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = runners();
      // Each row runs until it is cancelled.
      fleet.createChildAgentRunner.mockImplementation(() => {
        let stop!: () => void;
        const stopped = new Promise<string>((resolve) => {
          stop = () => resolve("cancelled");
        });
        return {
          async start() {},
          prompt: () => stopped,
          async steer() {},
          async followUp() {},
          async cancel() {
            stop();
          },
          async shutdown() {},
        };
      });
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(3),
        concurrency: 1,
      });
      await vi.waitFor(() =>
        expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(1),
      );
      await pi.emitExtensionEvent({ type: "session_shutdown" } as any, ctx);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  /** Rows that run until cancelled; `onSteer` decides whether a steer ends one with a reply. */
  function stoppable(onSteer: (text: string) => string | null) {
    const steers: string[] = [];
    const createChildAgentRunner = vi.fn(() => {
      let finish!: (value: string) => void;
      const finished = new Promise<string>((resolve) => {
        finish = resolve;
      });
      return {
        async start() {},
        prompt: () => finished,
        async steer(text: string) {
          steers.push(text);
          const reply = onSteer(text);
          if (reply !== null) finish(reply);
        },
        async followUp() {},
        async cancel() {
          finish("cancelled");
        },
        async shutdown() {},
      };
    });
    return { createChildAgentRunner, steers };
  }

  const results = (path: string) =>
    readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  it("counts rows waiting for a batch slot as queued", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = stoppable(() => "partial");
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(3),
        concurrency: 1,
      });
      const id = started?.details?.batch.batch_id;
      await vi.waitFor(() =>
        expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(1),
      );
      const status = await call(pi, ctx, { action: "status", id });
      expect(status?.details?.batch.running).toBe(1);
      expect(status?.details?.batch.queued).toBe(2);
      await call(pi, ctx, { action: "close", id, stop: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("with stop, steers the running rows to reply and leaves the rest unstarted", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = stoppable(() => "what I have so far");
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(4),
        concurrency: 2,
      });
      const batch = started?.details?.batch;
      await vi.waitFor(() =>
        expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(2),
      );
      const stopped = await call(pi, ctx, {
        action: "close",
        id: batch.batch_id,
        stop: true,
      });
      expect(fleet.steers).toHaveLength(2);
      expect(fleet.steers[0]).toContain("This batch is being stopped");
      expect(stopped?.details?.batch.outcome).toMatchObject({
        completed: 2,
        failed: 0,
        stopped: true,
      });
      expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(2);
      expect(results(batch.results_path).map((line) => line.result)).toEqual([
        expect.objectContaining({
          type: "succeeded",
          output: "what I have so far",
        }),
        expect.objectContaining({
          type: "succeeded",
          output: "what I have so far",
        }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("with stop, closes the rows queued for a session slot before the running rows reply", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = stoppable(() => "what I have so far");
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      // More rows at once than the session's 4 slots, so 2 wait in its queue.
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(6),
        concurrency: 6,
      });
      const id = started?.details?.batch.batch_id;
      await vi.waitFor(async () => {
        const status = await call(pi, ctx, { action: "status", id });
        expect(status?.details?.batch).toMatchObject({ running: 4, queued: 2 });
      });
      const runs = fleet.createChildAgentRunner.mock.calls.length;
      const stopped = await call(pi, ctx, { action: "close", id, stop: true });
      expect(fleet.steers).toHaveLength(4);
      expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(runs);
      expect(stopped?.details?.batch.outcome).toMatchObject({
        completed: 4,
        stopped: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("with stop, closes a row that ignores the steer once the grace period ends", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = stoppable(() => null);
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(1),
      });
      const batch = started?.details?.batch;
      await vi.waitFor(() =>
        expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(1),
      );
      const stopped = await call(pi, ctx, {
        action: "close",
        id: batch.batch_id,
        stop: true,
        grace_seconds: 0.05,
      });
      expect(fleet.steers).toHaveLength(1);
      expect(stopped?.details?.batch.outcome).toMatchObject({ failed: 1 });
      expect(results(batch.results_path)[0].result.type).toBe("canceled");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("without stop, close lets the running rows finish", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fleet = runners(() => gate);
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(3),
        concurrency: 1,
      });
      const batch = started?.details?.batch;
      await vi.waitFor(() =>
        expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(1),
      );
      await call(pi, ctx, { action: "close", id: batch.batch_id });
      release();
      const done = await call(pi, ctx, { action: "wait", id: batch.batch_id });
      expect(done?.details?.batch.outcome).toMatchObject({
        completed: 1,
        stopped: true,
      });
      expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(1);
      expect(results(batch.results_path)[0].result.output).toBe("answer");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stops and counts only the runs its own rows started, not a later run under a row's label", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = stoppable(() => "partial");
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const started = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(1),
      });
      const id = started?.details?.batch.batch_id;
      await vi.waitFor(() =>
        expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(1),
      );
      await call(pi, ctx, { action: "close", id, stop: true });
      expect(fleet.steers).toHaveLength(1);

      await call(pi, ctx, {
        name: "explorer",
        prompt: "again",
        label: "row-0",
      });
      await vi.waitFor(() =>
        expect(fleet.createChildAgentRunner).toHaveBeenCalledTimes(2),
      );
      const status = await call(pi, ctx, { action: "status", id });
      expect(status?.details?.batch.running).toBe(0);
      await call(pi, ctx, { action: "close", id, stop: true });
      expect(fleet.steers).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lifts a row's quiet mark when its run fails to start", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-"));
    try {
      const fleet = stoppable(() => "partial");
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
      );
      const open = await call(pi, ctx, {
        name: "explorer",
        prompt: "hold",
        label: "row-0",
      });
      const batch = await call(pi, ctx, {
        action: "batch",
        name: "explorer",
        input: rows(1),
      });
      const done = await call(pi, ctx, {
        action: "wait",
        id: batch?.details?.batch.batch_id,
      });
      expect(done?.details?.batch.outcome).toMatchObject({ failed: 1 });
      await call(pi, ctx, {
        action: "message",
        id: open?.details?.agent.agent_run_id,
        message: "finish",
      });
      const notices = () =>
        pi.sentMessages.filter(
          (m) => m.message?.customType === "recipe-agent-completions",
        );
      await vi.waitFor(() => expect(notices()).toHaveLength(1), {
        timeout: 3000,
      });
      await call(pi, ctx, {
        action: "close",
        id: open?.details?.agent.agent_run_id,
      });

      const later = await call(pi, ctx, {
        name: "explorer",
        prompt: "later",
        label: "row-0",
      });
      await call(pi, ctx, {
        action: "message",
        id: later?.details?.agent.agent_run_id,
        message: "finish",
      });
      await vi.waitFor(() => expect(notices()).toHaveLength(2), {
        timeout: 3000,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
