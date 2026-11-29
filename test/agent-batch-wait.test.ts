/** `wait: true` on the `agent` tool's batch action, and a row's own `cwd`. */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRecipesExtension } from "../src/pi-extension.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
});

function writeRecipe(root: string): string {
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
      `subagents: [${subagents.join(", ")}]`,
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

/** A Pi session whose rows answer once `release` is called, or after 20 ms when `held` is false. */
async function piSession(held = false) {
  const root = mkdtempSync(join(tmpdir(), "pi-recipe-batch-wait-"));
  roots.push(root);
  const recipeDir = writeRecipe(root);
  const projectDir = join(root, "project");
  for (const dir of [projectDir, join(root, "a"), join(root, "b")])
    mkdirSync(dir);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const workspaces: string[] = [];
  const createChildAgentRunner = vi.fn((opts: { workspaceDir: string }) => {
    workspaces.push(opts.workspaceDir);
    return {
      async start() {},
      async prompt() {
        await (held
          ? released
          : new Promise((resolve) => setTimeout(resolve, 20)));
        return "done";
      },
      async steer() {},
      async followUp() {},
      async cancel() {},
      async shutdown() {},
    };
  });
  const pi = createMockExtensionAPI();
  pi.flagValues.set("recipe", recipeDir);
  pi.flagValues.set("agent", "main");
  const ctx = {
    cwd: projectDir,
    hasUI: false,
    ui: { notify: vi.fn(), setWidget: vi.fn() },
    modelRegistry: { find: vi.fn() },
  } as any;
  createRecipesExtension({
    createChildAgentRunner: createChildAgentRunner as any,
  })(pi);
  await pi.emitExtensionEvent(
    { type: "session_start", reason: "startup" } as any,
    ctx,
  );
  const agent = (
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: any) => void,
  ) => pi.tools.get("agent")!.execute("call", params, signal, onUpdate, ctx);
  return {
    root,
    workspaces,
    createChildAgentRunner,
    agent,
    release,
  };
}

const text = (result: any): string => result?.content?.[0]?.text ?? "";
const rows = [
  { custom_id: "a", prompt: "go" },
  { custom_id: "b", prompt: "go" },
];

describe("a batch started with wait: true", () => {
  it("returns the batch's outcome in the same call, showing its progress while it runs", async () => {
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
    expect(updates[0]).toMatch(
      /^Waiting for batch batch-\w+ \(explorer\) \[2 rows · .*queued/,
    );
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
});
