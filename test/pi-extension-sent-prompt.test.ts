/** The session names the system prompt the extension sends in place of Pi's. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createRecipesExtension,
  SENT_SYSTEM_PROMPT_ENTRY_TYPE,
} from "../src/pi-extension.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

const CLOCK = {
  timeZone: "UTC",
  locale: "en-US",
  now: () => new Date("2026-11-09T12:00:00Z"),
};

const notify = vi.fn();

function extensionContext(cwd: string) {
  return {
    cwd,
    hasUI: true,
    ui: { notify, setWidget: vi.fn() },
    isIdle: () => true,
    modelRegistry: { find: vi.fn() },
  } as any;
}

function writeRecipe(root: string, system?: string) {
  const recipeDir = join(root, "recipe");
  mkdirSync(join(recipeDir, "agents"), { recursive: true });
  writeFileSync(
    join(recipeDir, "package.json"),
    `${JSON.stringify({ name: "demo", version: "1.0.0", pi: { agents: ["agents/*.yaml"] } })}\n`,
  );
  if (system) writeFileSync(join(recipeDir, "SYSTEM.md"), system);
  writeFileSync(
    join(recipeDir, "agents", "main.yaml"),
    [
      "name: main",
      "model:",
      "  name: openai/gpt-4.1",
      "tools: []",
      "skills: []",
      "subagents: []",
      "",
    ].join("\n"),
  );
  return recipeDir;
}

async function startRun(
  pi: ReturnType<typeof createMockExtensionAPI>,
  cwd: string,
  prompt: string,
) {
  return pi.emitExtensionEvent(
    {
      type: "before_agent_start",
      prompt,
      systemPrompt: "Default Pi prompt",
      systemPromptOptions: { selectedTools: [] },
    } as any,
    extensionContext(cwd),
  );
}

function recorded(pi: ReturnType<typeof createMockExtensionAPI>) {
  return pi.entries.filter(
    (entry) => entry.customType === SENT_SYSTEM_PROMPT_ENTRY_TYPE,
  );
}

describe("the sent system prompt", () => {
  it("records the prompt that replaces Pi's, once while it is unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-sent-prompt-"));
    try {
      const recipeDir = writeRecipe(root, "You triage support tickets.");
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      createRecipesExtension({ clock: CLOCK })(pi);

      const [result] = await startRun(pi, root, "first");
      const sent = (result as { systemPrompt: string }).systemPrompt;
      expect(sent.startsWith("You triage support tickets.")).toBe(true);
      expect(recorded(pi)).toEqual([
        { customType: SENT_SYSTEM_PROMPT_ENTRY_TYPE, data: { text: sent } },
      ]);

      await startRun(pi, root, "second");
      expect(recorded(pi)).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records the prompt again when what is sent changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-sent-prompt-"));
    try {
      const recipeDir = writeRecipe(root);
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      createRecipesExtension({ clock: CLOCK })(pi);

      const run = (systemPrompt: string) =>
        pi.emitExtensionEvent(
          {
            type: "before_agent_start",
            prompt: "hello",
            systemPrompt,
            systemPromptOptions: { selectedTools: [] },
          } as any,
          extensionContext(root),
        );
      const [first] = await run("Default Pi prompt");
      const [second] = await run("Default Pi prompt, with another tool");
      expect(recorded(pi).map((entry) => entry.data)).toEqual([
        { text: (first as { systemPrompt: string }).systemPrompt },
        { text: (second as { systemPrompt: string }).systemPrompt },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
