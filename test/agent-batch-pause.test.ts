/** A batch pauses when its rows keep failing fast, and a row can report itself blocked or failed. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSendMessageTool } from "../src/child/messages.js";
import { agentPiSession } from "./helpers/agent-session.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
});

type Answer = (opts: any, prompt: string) => Promise<unknown>;

/**
 * The clock batches time rows by, in ms: it moves only when a row advances
 * it, so a fast or slow failure never depends on how loaded the runner is.
 */
const clock = { ms: 0 };
const advance = (ms: number) => {
  clock.ms += ms;
};

/** A Pi session whose rows answer through `answer`, which a test may swap. */
async function piSession(first: Answer) {
  const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-pause-"));
  roots.push(root);
  const projectDir = join(root, "project");
  mkdirSync(projectDir);
  const answers = { current: first };
  const session = await agentPiSession(
    root,
    projectDir,
    (opts, prompt) => answers.current(opts, prompt),
    [],
    { batchNow: () => clock.ms, subagentConcurrency: 4 },
  );
  return { ...session, answers };
}

const text = (result: any): string => result?.content?.[0]?.text ?? "";
const rows = (prompts: string[]) =>
  prompts.map((prompt, i) => ({ custom_id: `row-${i}`, prompt }));
const failFast: Answer = async (_opts, prompt) => {
  if (prompt.includes("fail")) throw new Error("GET /v1/runtimes 500\nmore");
};
const sendMessage = (opts: any, params: object) =>
  createSendMessageTool(opts.messages.bus, opts.messages.id).execute(
    "call",
    params as never,
    undefined,
    undefined,
    undefined as never,
  );
const results = (batch: any) =>
  readFileSync(batch.results_path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).result.type);

describe("a batch whose rows keep failing fast", () => {
  it("pauses after three, starting no more, and a waited batch ends with the reason", async () => {
    const session = await piSession(failFast);
    const ended = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows(Array(10).fill("fail")),
      concurrency: 1,
      wait: true,
    });
    expect(session.createChildAgentRunner).toHaveBeenCalledTimes(3);
    expect(ended.details.batch.paused).toBe("GET /v1/runtimes 500");
    expect(ended.details.batch.outcome).toMatchObject({
      failed: 3,
      not_started: 7,
    });
    expect(text(ended)).toContain("paused: GET /v1/runtimes 500");
    expect(text(ended)).toContain("start the same batch again to resume");
  });

  it("does not pause when a success comes between the failures", async () => {
    const session = await piSession(failFast);
    const ended = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows(["fail", "fail", "ok", "fail", "fail", "ok"]),
      concurrency: 1,
      wait: true,
    });
    expect(ended.details.batch.paused).toBeUndefined();
    expect(ended.details.batch.outcome).toMatchObject({
      completed: 2,
      failed: 4,
      not_started: 0,
    });
  });

  it("does not pause on rows that fail slowly", async () => {
    // Each row takes 30 ms on the batch's clock, past fast_failure_seconds.
    const session = await piSession(async () => {
      advance(30);
      throw new Error("a real failure");
    });
    const ended = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows(Array(4).fill("fail")),
      concurrency: 1,
      fast_failure_seconds: 0.01,
      wait: true,
    });
    expect(ended.details.batch.paused).toBeUndefined();
    expect(ended.details.batch.outcome).toMatchObject({ failed: 4 });
  });

  it("times a row from when it gets its session slot, not from when it was queued for one", async () => {
    const queued = 12;
    let waited = false;
    const session: Awaited<ReturnType<typeof piSession>> = await piSession(
      async (opts, prompt) => {
        await failFast(opts, prompt);
        // The ok rows hold their slots until every row has started, rows 4-11
        // queued for one; then 100 ms pass on the batch's clock, once.
        while (session.createChildAgentRunner.mock.calls.length < queued)
          await new Promise((resolve) => setTimeout(resolve, 1));
        if (!waited) advance(100);
        waited = true;
      },
    );
    // Rows 4-11 wait 100 ms on the batch's clock for a slot, past fast_failure_seconds, then fail at once.
    const ended = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows([...Array(4).fill("ok"), ...Array(8).fill("fail")]),
      concurrency: queued,
      fast_failure_seconds: 0.05,
      wait: true,
    });
    expect(ended.details.batch.paused).toBe("GET /v1/runtimes 500");
  });

  it("resumes when started again: succeeded rows are skipped and the queue continues", async () => {
    const session = await piSession(failFast);
    const input = rows(["ok", "ok", "fail", "fail", "fail", "ok", "ok"]);
    const start = { action: "batch", name: "explorer", input, concurrency: 1 };
    const paused = await session.agent({ ...start, wait: true });
    expect(paused.details.batch.outcome).toMatchObject({
      completed: 2,
      failed: 3,
      not_started: 2,
    });
    session.answers.current = async () => {};
    const resumed = await session.agent({ ...start, wait: true });
    expect(resumed.details.batch.batch_id).toBe(paused.details.batch.batch_id);
    expect(resumed.details.batch.paused).toBeUndefined();
    expect(resumed.details.batch.outcome).toMatchObject({
      completed: 5,
      failed: 0,
      already_completed: 2,
    });
  });
});

describe("a row that reports its own outcome", () => {
  it("is recorded failed when it reports failed, counts toward the pause, and reruns on resume", async () => {
    const session = await piSession(async (opts) => {
      await sendMessage(opts, {
        to: "root",
        message: "incomplete: no trials ran (500)",
        deliver: "failed",
      });
    });
    const start = {
      action: "batch",
      name: "explorer",
      input: rows(Array(4).fill("go")),
      concurrency: 1,
    };
    const paused = await session.agent({ ...start, wait: true });
    expect(paused.details.batch.paused).toBe("incomplete: no trials ran (500)");
    expect(results(paused.details.batch)).toEqual([
      "errored",
      "errored",
      "errored",
    ]);
    session.answers.current = async () => {};
    const resumed = await session.agent({ ...start, wait: true });
    expect(resumed.details.batch.outcome).toMatchObject({
      completed: 4,
      already_completed: 0,
    });
  });

  it("holds the batch while a row is blocked, ends the wait with why, and carries on once messaged", async () => {
    const replies: string[] = [];
    const session = await piSession(async (opts, prompt) => {
      await new Promise((resolve) =>
        setTimeout(resolve, prompt.includes("block") ? 10 : 50),
      );
      if (!prompt.includes("block")) return;
      const reply = await sendMessage(opts, {
        to: "root",
        message: "platform unavailable: GET /v1/runtimes 500",
        deliver: "blocked",
      });
      replies.push(text(reply));
    });
    const blocked = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows(["block", "ok", "ok"]),
      concurrency: 2,
      wait: true,
    });
    const id = blocked.details.batch.batch_id;
    expect(text(blocked)).toContain(
      "blocked: platform unavailable: GET /v1/runtimes 500",
    );
    expect(text(blocked)).toContain('from="row-0"');
    // The other running row finishes meanwhile; the third waits for the block to lift.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const status = await session.agent({ action: "status", id });
    expect(text(status)).toContain(
      "row row-0 blocked: platform unavailable: GET /v1/runtimes 500",
    );
    expect(session.createChildAgentRunner).toHaveBeenCalledTimes(2);
    // A wait after the notice, and another, return at once: the row still waits for its reply.
    for (let again = 0; again < 2; again += 1) {
      const waited = await session.agent({ action: "wait", id });
      expect(text(waited)).toContain(
        "row row-0 blocked: platform unavailable: GET /v1/runtimes 500",
      );
      expect(waited.details.batch.outcome).toBeUndefined();
    }
    const sent = await session.agent({
      action: "message",
      id,
      message: "it is back up",
    });
    expect(text(sent)).toContain("Sent to the blocked rows row-0");
    const ended = await session.agent({ action: "wait", id });
    expect(ended.details.batch.outcome).toMatchObject({ completed: 3 });
    expect(replies[0]).toContain("it is back up");
  });

  it("ends a wait on a blocked run at once, and a message resumes it", async () => {
    const session = await piSession(async (opts) => {
      await sendMessage(opts, {
        to: "root",
        message: "no credentials",
        deliver: "blocked",
      });
    });
    const waited = await session.agent({
      name: "explorer",
      prompt: "go",
      label: "solo",
      wait: true,
    });
    expect(text(waited)).toContain("blocked: no credentials");
    const run = waited.details.agent.agent_run_id;
    const status = await session.agent({ action: "status", id: run });
    expect(text(status)).toContain("blocked: no credentials");
    for (let again = 0; again < 2; again += 1) {
      const waitedAgain = await session.agent({ action: "wait", id: run });
      expect(text(waitedAgain)).toContain("is blocked: no credentials");
    }
    await session.agent({ action: "message", id: run, message: "use mine" });
    const done = await session.agent({ action: "wait", id: run });
    expect(done.details.agent.status).toBe("completed");
  });

  it("holds a row queued for a session slot while another row is blocked, whatever the batch's concurrency", async () => {
    const prompted: string[] = [];
    const session = await piSession(async (opts, prompt) => {
      prompted.push(prompt);
      await new Promise((resolve) =>
        setTimeout(resolve, prompt.includes("block") ? 10 : 50),
      );
      if (!prompt.includes("block")) return;
      await sendMessage(opts, {
        to: "root",
        message: "platform unavailable",
        deliver: "blocked",
      });
    });
    // Eight rows at once over the session's four slots: four wait in its queue.
    const blocked = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows(["block", ...Array(7).fill("ok")]),
      concurrency: 8,
      wait: true,
    });
    const id = blocked.details.batch.batch_id;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(prompted).toHaveLength(4);
    const status = await session.agent({ action: "status", id });
    expect(status.details.batch.queued).toBe(4);
    await session.agent({ action: "message", id, message: "carry on" });
    const ended = await session.agent({ action: "wait", id });
    expect(ended.details.batch.outcome).toMatchObject({ completed: 8 });
    expect(prompted).toHaveLength(8);
  });

  it("starts no row queued for a slot once it pauses, and still ends", async () => {
    const prompted: string[] = [];
    const session = await piSession(async (opts, prompt) => {
      prompted.push(prompt);
      await failFast(opts, prompt);
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    // Rows 0-2 fail at once, and their slots go to rows 4-6; row 7 still waits for one.
    const ended = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows([...Array(3).fill("fail"), ...Array(9).fill("ok")]),
      concurrency: 8,
      wait: true,
    });
    expect(ended.details.batch.paused).toBe("GET /v1/runtimes 500");
    expect(prompted).toHaveLength(7);
    expect(results(ended.details.batch)).toContain("canceled");
  });
});
