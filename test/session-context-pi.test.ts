import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRecipesExtension } from "../src/pi-extension.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

/** `pi --recipe <recipe> --agent main` in `project`, with `session.context` set to `context`. */
async function start(root: string, context: string[], extra: string[] = []) {
  const recipeDir = join(root, "recipe");
  const projectDir = join(root, "project");
  mkdirSync(join(recipeDir, "defs"), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(recipeDir, "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      pi: { agents: ["defs/*.yaml"] },
    }),
  );
  writeFileSync(
    join(recipeDir, "defs", "main.yaml"),
    [
      "name: main",
      "ai:",
      "  model: anthropic/claude-haiku-5-5",
      "session:",
      "  context:",
      ...context.map((line) => `    ${line}`),
      ...extra,
      "tools: [read]",
    ].join("\n"),
  );
  const notify = vi.fn();
  const ctx = {
    cwd: projectDir,
    hasUI: true,
    ui: { notify, setWidget: vi.fn() },
    sessionManager: { getSessionId: () => "s1", getBranch: () => [] },
    modelRegistry: {
      find: vi.fn((provider: string, id: string) => ({ provider, id })),
      getApiKeyAndHeaders: vi.fn(async () => ({
        ok: true,
        apiKey: "test-key",
      })),
    },
  } as any;
  const pi = createMockExtensionAPI();
  pi.flagValues.set("recipe", recipeDir);
  pi.flagValues.set("agent", "main");
  createRecipesExtension()(pi);
  await pi.emitExtensionEvent(
    { type: "session_start", reason: "startup" } as any,
    ctx,
  );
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
    const { pi, ctx } = await start(root(), ["meter: true"]);
    const event = {
      type: "before_agent_start",
      prompt: "go",
      systemPrompt: "",
      systemPromptOptions: { sections: {} },
    } as any;

    await pi.emitExtensionEvent(event, ctx);

    expect(pi.activeTools).toEqual(["read"]);
    expect(event.systemPromptOptions.appendSystemPrompt).toContain(
      "After each turn the framework appends one line",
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
