/** Pi renders and records the Recipe's system prompt; the extension forces none. */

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
  it("is Pi's to render and record: nothing is forced and no entry is written", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-sent-prompt-"));
    try {
      const recipeDir = writeRecipe(root, "You triage support tickets.");
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      createRecipesExtension({ clock: CLOCK })(pi);

      const [result] = await startRun(pi, root, "first");
      expect(result).toEqual({});
      expect(recorded(pi)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
