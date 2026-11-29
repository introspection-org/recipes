/** A child run's usage as the extension reports it while the child streams. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRecipesExtension } from "../src/pi-extension.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

function extensionContext(cwd: string, opts: { isIdle?: () => boolean } = {}) {
  const authStorage = { kind: "shared-auth-storage" };
  return {
    cwd,
    hasUI: true,
    ui: { notify: vi.fn(), setWidget: vi.fn() },
    isIdle: opts.isIdle ?? (() => true),
    modelRegistry: {
      authStorage,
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
      { name: "demo", version: "1.0.0", pi: { agents: ["defs/*.yaml"] } },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(recipeDir, "SYSTEM.md"), "Base recipe prompt");
  const agentYaml = (name: string, subagents: string[]) =>
    [
      `name: ${name}`,
      "model:",
      "  name: openai/gpt-4.1",
      "  thinking_level: low",
      "tools: []",
      "skills: []",
      subagents.length > 0 ? "subagents:" : "subagents: []",
      ...subagents.map((sub) => `  - ${sub}`),
      "system_instructions:",
      "  mode: append",
      "  content: prompt",
      "",
    ].join("\n");
  writeFileSync(
    join(recipeDir, "defs", "main.yaml"),
    agentYaml("main", ["explorer"]),
  );
  writeFileSync(
    join(recipeDir, "defs", "explorer.yaml"),
    agentYaml("explorer", []),
  );
  return recipeDir;
}

describe("a child run's usage", () => {
  it("reports a child's usage while its message streams, then the real total", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-live-usage-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      let release!: () => void;
      const streamed = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached!: () => void;
      const midStream = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const createChildAgentRunner = vi.fn((opts: any = {}) => ({
        async start() {},
        async prompt() {
          opts.onEvent?.({
            type: "message_start",
            message: {
              role: "assistant",
              content: [],
              usage: {
                input: 5,
                output: 1,
                cacheRead: 100,
                cost: { total: 0.01 },
              },
            },
          });
          opts.onEvent?.({
            type: "message_update",
            message: { role: "assistant", content: [] },
            assistantMessageEvent: {
              type: "text_delta",
              delta: "a".repeat(800),
            },
          });
          reached();
          await streamed;
          opts.onEvent?.({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "done" }],
              usage: {
                input: 5,
                output: 150,
                cacheRead: 100,
                cost: { total: 0.03 },
              },
            },
          });
          opts.onAssistantMessage?.("done", "final");
          return "done";
        },
        async steer() {},
        async followUp() {},
        async cancel() {},
        async shutdown() {},
      }));
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      const ctx = extensionContext(projectDir);

      createRecipesExtension({ createChildAgentRunner })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );
      const started = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-1",
          { name: "explorer", prompt: "inspect" },
          undefined,
          undefined,
          ctx,
        );
      const id = started?.details?.agent?.agent_run_id;
      await midStream;
      const live = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-2",
          { action: "status", id },
          undefined,
          undefined,
          ctx,
        );
      expect(live?.details?.agent?.usage).toMatchObject({
        input_tokens: 5,
        output_tokens: 200,
        cache_read_tokens: 100,
        cost_usd: 0.01,
      });

      release();
      const completed = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-3",
          { action: "wait", id },
          undefined,
          undefined,
          ctx,
        );
      expect(completed?.details?.agent?.usage).toMatchObject({
        output_tokens: 150,
        cost_usd: 0.03,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
