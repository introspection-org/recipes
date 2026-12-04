/** A local Pi's child runner on the model its caller chose: the alias and `ai.fallbacks` still apply. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRecipe } from "../src/recipe/resolve.js";

const mocks = vi.hoisted(() => ({ createAgentSession: vi.fn() }));

vi.mock("../src/session.js", () => ({
  createAgentSessionInternal: mocks.createAgentSession,
}));

import { createRecipeChildAgentRunner } from "../src/child/agent.js";

const roots: string[] = [];
afterEach(() => {
  mocks.createAgentSession.mockReset();
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
});

/** Pi's registry on a host logged in to the providers in `loggedIn`. */
function registry(loggedIn: string[]) {
  const model = (provider: string, id: string) => ({
    provider,
    id,
    api: `${provider}-api`,
    headers: {},
  });
  const models: Record<string, any> = Object.fromEntries(
    [
      ["anthropic", "claude-sonnet-5-5"],
      ["anthropic", "claude-haiku-5"],
      ["openai", "gpt-6-luna"],
      ["openai-codex", "gpt-6-luna"],
    ].map(([provider, id]) => [`${provider}/${id}`, model(provider!, id!)]),
  );
  return {
    find: (provider: string, id: string) => models[`${provider}/${id}`],
    getApiKeyAndHeaders: async (target: any) =>
      loggedIn.includes(target.provider)
        ? { ok: true, apiKey: `${target.provider}-token`, env: {} }
        : { ok: true },
  } as any;
}

function reviewerRecipe() {
  const root = mkdtempSync(join(tmpdir(), "recipe-child-run-model-"));
  roots.push(root);
  const recipeDir = join(root, "recipe");
  const workspaceDir = join(root, "workspace");
  mkdirSync(join(recipeDir, "agents"), { recursive: true });
  mkdirSync(workspaceDir);
  writeFileSync(
    join(recipeDir, "package.json"),
    JSON.stringify({ name: "acme", version: "1.0.0", pi: {} }),
  );
  writeFileSync(
    join(recipeDir, "agents", "reviewer.yaml"),
    [
      "name: reviewer",
      "ai:",
      "  model: anthropic/claude-sonnet-5-5",
      "  allowed_models: [openai/gpt-6-luna]",
      "  fallbacks: [anthropic/claude-haiku-5]",
      "tools: []",
      "",
    ].join("\n"),
  );
  return { recipe: resolveRecipe({ recipeDir }), workspaceDir };
}

async function startedOn(
  loggedIn: string[],
  runModel?: { model?: string; thinkingLevel?: "high" },
) {
  const { recipe, workspaceDir } = reviewerRecipe();
  mocks.createAgentSession.mockResolvedValue({
    session: { messages: [], prompt: vi.fn(), abort: vi.fn() },
    dispose: vi.fn(async () => {}),
  });
  const runner = createRecipeChildAgentRunner({
    recipe,
    workspaceDir,
    agentName: "reviewer",
    env: {},
    modelRegistry: registry(loggedIn),
    ...(runModel ? { runModel } : {}),
  });
  await runner.start();
  const options = mocks.createAgentSession.mock.calls[0]![0];
  await runner.shutdown();
  const spec = (model: any) => `${model.provider}/${model.id}`;
  return {
    models: [options.modelOverride, ...(options.modelFallbacks ?? [])].map(
      spec,
    ),
    runModel: options.runModel,
  };
}

describe("a child runner's model, chosen per run", () => {
  it("starts on the chosen model, the agent's fallbacks after it", async () => {
    const started = await startedOn(["openai", "anthropic"], {
      model: "openai/gpt-6-luna",
      thinkingLevel: "high",
    });
    expect(started.models).toEqual([
      "openai/gpt-6-luna",
      "anthropic/claude-haiku-5",
    ]);
    // The session checks the transport against the chosen model and takes its thinking level.
    expect(started.runModel).toEqual({
      model: "openai/gpt-6-luna",
      thinkingLevel: "high",
    });
  });

  it("runs the chosen openai model as openai-codex on a ChatGPT login", async () => {
    const started = await startedOn(["openai-codex", "anthropic"], {
      model: "openai/gpt-6-luna",
    });
    expect(started.models).toEqual([
      "openai-codex/gpt-6-luna",
      "anthropic/claude-haiku-5",
    ]);
  });

  it("falls back when the chosen model has no credential here", async () => {
    const started = await startedOn(["anthropic"], {
      model: "openai/gpt-6-luna",
    });
    expect(started.models).toEqual(["anthropic/claude-haiku-5"]);
  });

  it("starts on the agent's ai.model without a choice, as before", async () => {
    const started = await startedOn(["openai", "anthropic"]);
    expect(started.models).toEqual([
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-haiku-5",
    ]);
    expect(started.runModel).toBeUndefined();
  });

  it("refuses a model the agent does not allow before any session", async () => {
    const { recipe, workspaceDir } = reviewerRecipe();
    const runner = createRecipeChildAgentRunner({
      recipe,
      workspaceDir,
      agentName: "reviewer",
      env: {},
      modelRegistry: registry(["anthropic"]),
      runModel: { model: "acme/model-1" },
    });
    await expect(runner.start()).rejects.toThrow(
      /cannot run on acme\/model-1: it allows anthropic\/claude-sonnet-5-5, openai\/gpt-6-luna/,
    );
    expect(mocks.createAgentSession).not.toHaveBeenCalled();
  });
});
