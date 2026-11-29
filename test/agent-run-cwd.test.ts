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
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import type { RecipeSessionHandle } from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";
import { agentPiSession } from "./helpers/agent-session.js";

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

/** A Pi session whose child runners record where each run works. */
async function piSession() {
  const root = tempRoot();
  const projectDir = join(root, "project");
  const worktree = join(root, "worktree");
  mkdirSync(projectDir);
  mkdirSync(worktree);
  writeFileSync(join(root, "notes.txt"), "not a folder");
  const session = await agentPiSession(root, projectDir);
  return { root, projectDir, worktree, ...session };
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
      `(explorer: explorer) in ${real} [completed · `,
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
    expect(done.cwd).toBe("sub");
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
