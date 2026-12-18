import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extensionContext,
  startRecipeAgent,
} from "./helpers/recipes-extension.js";

/** `pi --recipe <recipe> --agent main` in `project`, with `session.context` set to `context`. */
async function start(root: string, context: string[], extra: string[] = []) {
  const recipeDir = join(root, "recipe");
  const projectDir = join(root, "project");
  const files = {
    "package.json": JSON.stringify({
      name: "demo",
      pi: { agents: ["*.yaml"] },
    }),
    "main.yaml": [
      "name: main",
      "ai:",
      "  model: anthropic/claude-haiku-5-5",
      "session:",
      "  context:",
      ...context.map((line) => `    ${line}`),
      ...extra,
      "tools: [read]",
    ].join("\n"),
  };
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(recipeDir, { recursive: true });
  for (const [name, body] of Object.entries(files))
    writeFileSync(join(recipeDir, name), body);
  const notify = vi.fn();
  const ctx = {
    ...extensionContext(projectDir, notify),
    sessionManager: { getSessionId: () => "s1", getBranch: () => [] },
  };
  const pi = await startRecipeAgent(recipeDir, ctx);
  return { pi, ctx, notify };
}

describe("session.context under pi --recipe", () => {
  const roots: string[] = [];
  const previousExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = previousExitCode;
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });

  const root = () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-recipe-session-context-"));
    roots.push(dir);
    return dir;
  };

  it("applies the block with its own hooks and offers the context tool", async () => {
    const { pi, notify } = await start(root(), [
      "editing: tool",
      "meter: true",
    ]);

    expect(pi.activeTools).toEqual(["context", "read"]);
    expect(notify).not.toHaveBeenCalledWith(
      expect.stringContaining("cannot apply Recipe"),
      "warning",
    );
    expect(process.exitCode).toBe(previousExitCode);
  });

  it("adds the note to the system prompt after the Recipe's own prompt", async () => {
    const { pi, ctx } = await start(root(), ["meter: true", "editing: tool"]);
    const event = {
      type: "before_agent_start",
      prompt: "go",
      systemPrompt: "",
      systemPromptOptions: { sections: {} },
    } as any;

    await pi.emitExtensionEvent(event, ctx);

    expect(pi.activeTools).toEqual(["context", "read"]);
    expect(event.systemPromptOptions.appendSystemPrompt).toContain(
      "Your context is editable with the context tool",
    );
  });

  it("keeps the note after an agent prompt that replaces Pi's", async () => {
    const { pi, ctx } = await start(
      root(),
      ["editing: tool"],
      ["system_instructions:", "  mode: replace", "  content: Solve the task."],
    );
    const event = {
      type: "before_agent_start",
      prompt: "go",
      systemPrompt: "",
      systemPromptOptions: { sections: {} },
    } as any;

    await pi.emitExtensionEvent(event, ctx);

    expect(event.systemPromptOptions.customPrompt).toContain("Solve the task.");
    expect(event.systemPromptOptions.appendSystemPrompt).toContain(
      "context tool",
    );
  });

  it("still refuses the rest of session", async () => {
    const { pi, notify } = await start(
      root(),
      ["meter: true"],
      ["  tool_execution: parallel"],
    );

    expect(pi.activeTools).toEqual([]);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("cannot apply Recipe session"),
      "warning",
    );
  });
});
