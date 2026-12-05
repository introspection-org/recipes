import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import {
  createRecipesExtension,
  type RecipesExtensionOptions,
} from "../../src/pi-extension.js";
import { createMockExtensionAPI } from "./mock-extension.js";

/**
 * A Recipe with a `main` agent that may start an `explorer` subagent; each
 * agent has `tools`, and `extra` lines end each agent.
 */
export function writeAgentRecipe(
  root: string,
  extra: string[] = [],
  tools: string[] = [],
): string {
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
      `tools: [${tools.join(", ")}]`,
      "skills: []",
      `subagents: [${subagents.join(", ")}]`,
      ...extra,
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

/**
 * A Pi session on that Recipe, started in `projectDir`, whose child runners
 * record where each run works and answer once `answer`, given the runner's
 * options and its prompt, resolves. Its agents have `tools`; `extension`
 * adds to the Recipes extension's options.
 */
export async function agentPiSession(
  root: string,
  projectDir: string,
  answer: (opts: any, prompt: string) => Promise<unknown> = async () => {},
  tools: string[] = [],
  extension: RecipesExtensionOptions = {},
) {
  const recipeDir = writeAgentRecipe(root, [], tools);
  const workspaces: string[] = [];
  const createChildAgentRunner = vi.fn((opts: any) => {
    workspaces.push(opts.workspaceDir);
    return {
      async start() {},
      async prompt(prompt: string) {
        await answer(opts, prompt);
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
    ...extension,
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
  return { pi, workspaces, createChildAgentRunner, agent };
}
