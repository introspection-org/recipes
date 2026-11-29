/** The `agent` tool's `cwd`: a run, or a batch's rows, working in another folder. */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRecipesExtension } from "../src/pi-extension.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import type { RecipeSessionHandle } from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
  while (cleanups.length > 0) cleanups.pop()!();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-recipe-run-cwd-"));
  roots.push(root);
  return root;
}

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

/** A Pi session whose child runners record where each run works. */
async function piSession() {
  const root = tempRoot();
  const recipeDir = writeRecipe(root);
  const projectDir = join(root, "project");
  const worktree = join(root, "worktree");
  mkdirSync(projectDir);
  mkdirSync(worktree);
  writeFileSync(join(root, "notes.txt"), "not a folder");
  const workspaces: string[] = [];
  const createChildAgentRunner = vi.fn((opts: { workspaceDir: string }) => {
    workspaces.push(opts.workspaceDir);
    return {
      async start() {},
      async prompt() {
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
  const agent = (params: Record<string, unknown>) =>
    pi.tools.get("agent")!.execute("call", params, undefined, undefined, ctx);
  return {
    root,
    projectDir,
    worktree,
    workspaces,
    createChildAgentRunner,
    agent,
  };
}

const text = (result: any): string => result?.content?.[0]?.text ?? "";

describe("agent cwd in a Pi session", () => {
  it("starts a run in the folder it names, and says so", async () => {
    const session = await piSession();
    const started = await session.agent({
      name: "explorer",
      prompt: "go",
      cwd: session.worktree,
      wait: true,
    });
    const real = realpathSync(session.worktree);
    expect(session.workspaces).toEqual([real]);
    expect(started?.details?.agent?.cwd).toBe(real);
    expect(text(started)).toContain(
      `(explorer: explorer) in ${real} [completed]`,
    );
  });

  it("resolves a relative cwd against the parent's, following symlinks", async () => {
    const session = await piSession();
    symlinkSync(session.worktree, join(session.root, "link"));
    await session.agent({
      name: "explorer",
      prompt: "go",
      cwd: "../link",
      wait: true,
    });
    expect(session.workspaces).toEqual([realpathSync(session.worktree)]);
  });

  it("refuses a missing or non-directory cwd and starts nothing", async () => {
    const session = await piSession();
    const missing = await session.agent({
      name: "explorer",
      prompt: "go",
      cwd: "../gone",
    });
    expect(missing?.isError).toBe(true);
    expect(text(missing)).toMatch(/cwd \.\.\/gone does not exist/);
    const file = await session.agent({
      name: "explorer",
      prompt: "go",
      cwd: "../notes.txt",
    });
    expect(file?.isError).toBe(true);
    expect(text(file)).toMatch(/cwd \.\.\/notes\.txt is not a directory/);
    expect(session.createChildAgentRunner).not.toHaveBeenCalled();
    const status = await session.agent({ action: "status" });
    expect(text(status)).toBe("No agent runs.");
  });

  it("runs where the parent works when no cwd is named", async () => {
    const session = await piSession();
    const started = await session.agent({
      name: "explorer",
      prompt: "go",
      wait: true,
    });
    expect(session.workspaces).toEqual([session.projectDir]);
    expect(started?.details?.agent).not.toHaveProperty("cwd");
    expect(text(started)).not.toContain(" in ");
  });

  it("starts every batch row in the batch's cwd, and refuses a bad one", async () => {
    const session = await piSession();
    const refused = await session.agent({
      action: "batch",
      name: "explorer",
      input: [{ custom_id: "a", prompt: "go" }],
      cwd: "../gone",
    });
    expect(refused?.isError).toBe(true);
    expect(session.createChildAgentRunner).not.toHaveBeenCalled();

    const started = await session.agent({
      action: "batch",
      name: "explorer",
      input: [
        { custom_id: "a", prompt: "go" },
        { custom_id: "b", prompt: "go" },
      ],
      cwd: "../worktree",
    });
    await session.agent({
      action: "wait",
      id: started?.details?.batch?.batch_id,
    });
    const real = realpathSync(session.worktree);
    expect(session.workspaces).toEqual([real, real]);
    // Results stay with the parent's session, not in the folder the rows work in.
    expect(started?.details?.batch?.results_path).toContain(
      join(session.projectDir, ".pi", "agents", "batches"),
    );
  });
});

describe("agent cwd in process", () => {
  function controller() {
    const { recipeDir, workspaceDir, cleanup } = writeFixtureRecipe({
      subagents: ["helper"],
    });
    cleanups.push(cleanup);
    const cwds: string[] = [];
    const runs = createInProcessRunController({
      recipe: resolveRecipe({ recipeDir }),
      cwd: workspaceDir,
      env: cleanEnv(),
      sessionFactory: async (options) => {
        cwds.push(options.cwd!);
        return {
          session: {
            messages: [{ role: "assistant", content: "done" }],
            prompt: vi.fn(async () => {}),
            steer: vi.fn(async () => {}),
            abort: vi.fn(async () => {}),
          },
          dispose: vi.fn(async () => {}),
        } as unknown as RecipeSessionHandle;
      },
    });
    return { runs, cwds, workspaceDir };
  }

  it("starts a session in the folder it names, relative to the parent's", async () => {
    const { runs, cwds, workspaceDir } = controller();
    mkdirSync(join(workspaceDir, "sub"));
    const run = await runs.start({ name: "helper", prompt: "go", cwd: "sub" });
    const done = await runs.wait(run.agent_run_id);
    const real = realpathSync(join(workspaceDir, "sub"));
    expect(cwds).toEqual([real]);
    expect(done.cwd).toBe(real);
  });

  it("refuses a missing cwd before anything starts", async () => {
    const { runs, cwds } = controller();
    await expect(
      runs.start({ name: "helper", prompt: "go", cwd: "missing" }),
    ).rejects.toThrow(/cwd missing does not exist/);
    expect(runs.list()).toEqual([]);
    expect(cwds).toEqual([]);
  });

  it("keeps the parent's working directory without a cwd", async () => {
    const { runs, cwds, workspaceDir } = controller();
    const run = await runs.start({ name: "helper", prompt: "go" });
    const done = await runs.wait(run.agent_run_id);
    expect(cwds).toEqual([workspaceDir]);
    expect(done).not.toHaveProperty("cwd");
  });
});
