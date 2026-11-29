/** `wait: true` on the `agent` tool's batch action, and a row's own `cwd`. */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentPiSession } from "./helpers/agent-session.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
});

/** A Pi session whose rows answer once `release` is called, or after 20 ms when `held` is false. */
async function piSession(held = false) {
  const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-wait-"));
  roots.push(root);
  const projectDir = join(root, "project");
  for (const dir of [projectDir, join(root, "a"), join(root, "b")])
    mkdirSync(dir);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const session = await agentPiSession(root, projectDir, () =>
    held ? released : new Promise((resolve) => setTimeout(resolve, 20)),
  );
  return { root, release, ...session };
}

const text = (result: any): string => result?.content?.[0]?.text ?? "";
const rows = [
  { custom_id: "a", prompt: "go" },
  { custom_id: "b", prompt: "go" },
];

describe("a batch started with wait: true", () => {
  it("returns the batch's outcome in the same call, showing nothing while it runs", async () => {
    const session = await piSession();
    const updates: string[] = [];
    const ended = await session.agent(
      { action: "batch", name: "explorer", input: rows, wait: true },
      undefined,
      (update) => updates.push(text(update)),
    );
    expect(ended?.details?.batch?.outcome).toMatchObject({
      completed: 2,
      failed: 0,
    });
    expect(text(ended)).toMatch(
      /^batch batch-\w+ \(explorer\) \[2 rows · 2 succeeded · 0 failed · 0 already done\] results: .*results\.jsonl$/,
    );
    expect(updates).toEqual([]);
  });

  it("leaves a start with wait: true just as quiet until its result", async () => {
    const session = await piSession();
    const updates: string[] = [];
    const ended = await session.agent(
      { name: "explorer", prompt: "go", wait: true },
      undefined,
      (update) => updates.push(text(update)),
    );
    expect(text(ended)).toMatch(
      /^run agent-run-\d+ \(explorer: explorer\) \[completed · \d\d:\d\d\]\n/,
    );
    expect(updates).toEqual([]);
  });

  it("stops waiting on an abort while the batch keeps running", async () => {
    const session = await piSession(true);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    const stopped = await session.agent(
      { action: "batch", name: "explorer", input: rows, wait: true },
      abort.signal,
    );
    expect(text(stopped)).toMatch(/^Stopped waiting: batch .* keeps running\./);
    const id = stopped?.details?.batch?.batch_id;
    const status = await session.agent({ action: "status", id });
    expect(status?.details?.batch?.outcome).toBeUndefined();
    session.release();
    const ended = await session.agent({ action: "wait", id });
    expect(ended?.details?.batch?.outcome?.completed).toBe(2);
  });

  it("without wait returns at once, as before", async () => {
    const session = await piSession(true);
    const started = await session.agent({
      action: "batch",
      name: "explorer",
      input: rows,
    });
    expect(text(started)).toMatch(/^Started batch /);
    expect(started?.details?.batch?.outcome).toBeUndefined();
    session.release();
    await session.agent({
      action: "wait",
      id: started?.details?.batch?.batch_id,
    });
  });
});

describe("a batch row's cwd", () => {
  it("overrides the call's cwd for that row, and a bad one starts nothing", async () => {
    const session = await piSession();
    const refused = await session.agent({
      action: "batch",
      name: "explorer",
      input: [{ custom_id: "a", prompt: "go", cwd: "../gone" }],
    });
    expect(refused?.isError).toBe(true);
    expect(text(refused)).toMatch(/cwd \.\.\/gone does not exist/);
    expect(session.createChildAgentRunner).not.toHaveBeenCalled();

    await session.agent({
      action: "batch",
      name: "explorer",
      input: [
        { custom_id: "a", prompt: "go" },
        { custom_id: "b", prompt: "go", cwd: "../b" },
      ],
      cwd: "../a",
      concurrency: 1,
      wait: true,
    });
    expect(session.workspaces).toEqual([
      realpathSync(join(session.root, "a")),
      realpathSync(join(session.root, "b")),
    ]);
  });

  it("never resumes another folder's results, even into the same directory", async () => {
    const session = await piSession();
    const rows = [{ custom_id: "a", prompt: "go" }];
    const batch = (cwd: string, directory?: string) =>
      session.agent({
        action: "batch",
        name: "explorer",
        input: rows,
        cwd,
        ...(directory ? { directory } : {}),
        wait: true,
      });
    const first = await batch("../a");
    const second = await batch("../b");
    expect(second?.details?.batch?.batch_id).not.toBe(
      first?.details?.batch?.batch_id,
    );
    await batch("../a", "shared");
    await batch("../b", "shared");
    expect(session.workspaces).toEqual(
      ["a", "b", "a", "b"].map((dir) => realpathSync(join(session.root, dir))),
    );
  });
});
