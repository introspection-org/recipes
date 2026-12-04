/** The `agent` tool's `model` and `thinking_level`: a run started on a model its agent allows. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentTool,
  type AgentRunController,
  type AgentRunEvent,
  type AgentRunSummary,
} from "../src/agents.js";
import { createAgentBatches } from "../src/batch/agent-batches.js";
import type { BatchOutcome } from "../src/batch/index.js";
import { createRecipesExtension } from "../src/pi-extension.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import {
  agentWithRunModel,
  RecipeRunModelError,
} from "../src/recipe/run-model.js";
import { createInProcessRunController } from "../src/run-controller.js";
import {
  createAgentSessionInternal,
  type RecipeSessionHandle,
} from "../src/session.js";
import { cleanEnv } from "../src/test-utils.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
});

const DEFAULT = "anthropic/claude-sonnet-5-5";
const ALLOWED = ["openai/gpt-6-luna", "google/gemini-3-pro"];

/**
 * A `lead` that may start a `reviewer`, which allows two more models and
 * falls back to a third, and an `explorer`, which allows none.
 */
function writeRecipe(
  models: { lead?: string; reviewer?: string[]; fallbacks?: string[] } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "recipe-run-model-"));
  roots.push(root);
  const recipeDir = join(root, "recipe");
  const workspaceDir = join(root, "workspace");
  mkdirSync(join(recipeDir, "agents"), { recursive: true });
  mkdirSync(workspaceDir);
  writeFileSync(
    join(recipeDir, "package.json"),
    JSON.stringify({ name: "acme", version: "1.0.0", pi: {} }),
  );
  const agent = (name: string, ai: string[], subagents: string[] = []) =>
    writeFileSync(
      join(recipeDir, "agents", `${name}.yaml`),
      [
        `name: ${name}`,
        "ai:",
        ...ai.map((line) => `  ${line}`),
        "tools: []",
        `subagents: [${subagents.join(", ")}]`,
        "",
      ].join("\n"),
    );
  agent("lead", [`model: ${models.lead ?? DEFAULT}`], ["reviewer", "explorer"]);
  const reviewer = models.reviewer ?? [DEFAULT, ...ALLOWED];
  agent("reviewer", [
    `model: ${reviewer[0]}`,
    "thinking_level: low",
    `allowed_models: [${reviewer.slice(1).join(", ")}]`,
    ...(models.fallbacks
      ? [`fallbacks: [${models.fallbacks.join(", ")}]`]
      : []),
  ]);
  agent("explorer", [`model: ${DEFAULT}`]);
  return { root, recipeDir, workspaceDir };
}

const text = (result: any): string => result?.content?.[0]?.text ?? "";

describe("ai.allowed_models in an agent file", () => {
  it("resolves onto the agent, and never changes its model", () => {
    const { recipeDir } = writeRecipe();
    const reviewer = resolveRecipe({ recipeDir }).selectAgent("reviewer");
    expect(reviewer.modelSpec).toBe(DEFAULT);
    expect(reviewer.modelConfig?.allowedModels).toEqual(ALLOWED);
  });

  it("is inherited with from, until a child declares ai.model", () => {
    const { recipeDir } = writeRecipe();
    writeFileSync(
      join(recipeDir, "agents", "strict.yaml"),
      [
        "name: strict",
        "from: reviewer",
        "ai:",
        "  thinking_level: high",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(recipeDir, "agents", "fresh.yaml"),
      ["name: fresh", "from: reviewer", "ai:", `  model: ${DEFAULT}`, ""].join(
        "\n",
      ),
    );
    const recipe = resolveRecipe({ recipeDir });
    expect(recipe.selectAgent("strict").modelConfig?.allowedModels).toEqual(
      ALLOWED,
    );
    expect(
      recipe.selectAgent("fresh").modelConfig?.allowedModels,
    ).toBeUndefined();
  });
});

describe("agentWithRunModel", () => {
  const reviewer = () =>
    resolveRecipe({ recipeDir: writeRecipe().recipeDir }).selectAgent(
      "reviewer",
    );

  it("runs an allowed model, keeping the agent's other ai settings", () => {
    const agent = agentWithRunModel(reviewer(), {
      model: " openai/gpt-6-luna ",
    });
    expect(agent.modelSpec).toBe("openai/gpt-6-luna");
    expect(agent.modelConfig?.name).toBe("openai/gpt-6-luna");
    expect(agent.thinkingLevel).toBe("low");
    expect(agent.modelConfig?.allowedModels).toEqual(ALLOWED);
  });

  it("is the agent itself without a request, or with its own model", () => {
    const agent = reviewer();
    expect(agentWithRunModel(agent, undefined)).toBe(agent);
    expect(agentWithRunModel(agent, { model: DEFAULT })).toBe(agent);
  });

  it("overrides the thinking level alone", () => {
    const agent = agentWithRunModel(reviewer(), { thinkingLevel: "xhigh" });
    expect(agent.modelSpec).toBe(DEFAULT);
    expect(agent.thinkingLevel).toBe("xhigh");
  });

  it("refuses a model the agent does not allow, naming the ones it does", () => {
    expect(() =>
      agentWithRunModel(reviewer(), { model: "acme/model-1" }),
    ).toThrow(
      new RecipeRunModelError(
        `Agent "reviewer" cannot run on acme/model-1: it allows ${DEFAULT}, ${ALLOWED.join(", ")}`,
      ),
    );
  });

  it("refuses an unknown thinking level", () => {
    expect(() =>
      agentWithRunModel(reviewer(), { thinkingLevel: "extreme" as never }),
    ).toThrow(/Unknown thinking_level "extreme"/);
  });
});

/** An in-process controller whose child sessions record what they were constructed with. */
function inProcess() {
  const { recipeDir, workspaceDir } = writeRecipe();
  const recipe = resolveRecipe({ recipeDir });
  const constructed: any[] = [];
  const events: AgentRunEvent[] = [];
  const runs = createInProcessRunController({
    recipe,
    cwd: workspaceDir,
    env: cleanEnv(),
    onAgentRunEvent: (event) => {
      events.push(event);
    },
    sessionFactory: async (options) => {
      constructed.push(options);
      options.onEvent?.({ type: "agent_start" } as never);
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
  cleanups.push(() => runs.shutdown());
  const tool = createAgentTool(runs, recipe.selectAgent("lead").subagents);
  const agent = (params: Record<string, unknown>) =>
    tool.execute("call", params as never, undefined, undefined, {} as never);
  return { runs, tool, agent, constructed, events };
}

/**
 * The `agent` tool on a host's own controller. `supportsRunModel` declares the
 * capability; `records` makes `start` record the model it was given, as a
 * controller that honours it does.
 */
function hostTool(opts: { supportsRunModel?: boolean; records?: boolean }) {
  const { recipeDir } = writeRecipe();
  const recipe = resolveRecipe({ recipeDir });
  const closed: string[] = [];
  const summary = {
    agent_run_id: "host-run-1",
    invocation_name: "reviewer",
    agent_name: "reviewer",
    label: "review",
    prompt: "review",
    status: "running" as const,
    started_at: 0,
    last_activity_at: 0,
  };
  const controller = {
    ...(opts.supportsRunModel ? { supportsRunModel: true } : {}),
    list: () => [],
    get: () => summary,
    start: vi.fn(async (input: { model?: string; thinkingLevel?: string }) =>
      opts.records
        ? {
            ...summary,
            ...(input.model ? { model: input.model } : {}),
            ...(input.thinkingLevel
              ? { thinking_level: input.thinkingLevel }
              : {}),
          }
        : summary,
    ),
    wait: async () => summary,
    message: async () => summary,
    interrupt: async () => summary,
    close: async (id: string) => {
      closed.push(id);
      return { ...summary, status: "closed" as const };
    },
    shutdown: async () => {},
  };
  const tool = createAgentTool(
    controller as unknown as AgentRunController,
    recipe.selectAgent("lead").subagents,
  );
  return { tool, controller, closed };
}

describe("the agent tool's model, in process", () => {
  it("starts a run on a model its agent allows, and records it", async () => {
    const { agent, constructed, events } = inProcess();
    const started = await agent({
      name: "reviewer",
      prompt: "review",
      model: "openai/gpt-6-luna",
      thinking_level: "high",
      wait: true,
    });
    expect(started.isError).toBeUndefined();
    expect(constructed[0].runModel).toEqual({
      model: "openai/gpt-6-luna",
      thinkingLevel: "high",
    });
    const run = (started.details as any).agent;
    expect(run).toMatchObject({
      model: "openai/gpt-6-luna",
      thinking_level: "high",
    });
    expect(text(started)).toContain(
      "(reviewer: review) on openai/gpt-6-luna (thinking high) [completed",
    );
    expect(events[0]).toMatchObject({
      agent_name: "reviewer",
      model: "openai/gpt-6-luna",
      thinking_level: "high",
    });
  });

  it("refuses a model not in the agent's allowed list, and starts nothing", async () => {
    const { agent, runs, constructed } = inProcess();
    const refused = await agent({
      name: "reviewer",
      prompt: "review",
      model: "acme/model-1",
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toBe(
      `Agent start failed: Agent "reviewer" cannot run on acme/model-1: it allows ${DEFAULT}, ${ALLOWED.join(", ")}`,
    );
    expect(runs.list()).toEqual([]);
    expect(constructed).toEqual([]);
  });

  it("refuses any other model for an agent that allows none", async () => {
    const { agent, runs } = inProcess();
    const refused = await agent({
      name: "explorer",
      prompt: "look",
      model: "openai/gpt-6-luna",
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain(
      `Agent "explorer" cannot run on openai/gpt-6-luna: it runs only on ${DEFAULT}, and lists no ai.allowed_models`,
    );
    expect(runs.list()).toEqual([]);
  });

  it("runs on the agent's own model without one, as before", async () => {
    const { agent, constructed, events } = inProcess();
    const started = await agent({
      name: "reviewer",
      prompt: "review",
      wait: true,
    });
    expect(constructed[0]).not.toHaveProperty("runModel");
    const run = (started.details as any).agent;
    expect(run).not.toHaveProperty("model");
    expect(run).not.toHaveProperty("thinking_level");
    expect(text(started)).not.toContain(" on ");
    expect(events[0]).not.toHaveProperty("model");
  });

  it("checks the model again when a host's code starts the run itself", async () => {
    const { runs } = inProcess();
    await expect(
      runs.start({ name: "reviewer", prompt: "go", model: "acme/model-1" }),
    ).rejects.toThrow(RecipeRunModelError);
    expect(runs.list()).toEqual([]);
  });

  it("refuses a model or thinking_level on a host's controller that does not declare supportsRunModel, before start", async () => {
    const { tool, controller } = hostTool({});
    for (const asked of [
      { model: "openai/gpt-6-luna" },
      { thinking_level: "high" },
    ]) {
      const refused = await tool.execute(
        "call",
        { name: "reviewer", prompt: "review", ...asked } as never,
        undefined,
        undefined,
        {} as never,
      );
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain(
        "This host's run controller cannot choose a run's model or thinking_level, so nothing was started",
      );
    }
    expect(controller.start).not.toHaveBeenCalled();
  });

  it("starts a run without a model on a host's controller that does not declare supportsRunModel, as before", async () => {
    const { tool, controller } = hostTool({});
    const started = await tool.execute(
      "call",
      // The agent's own model is no override.
      { name: "reviewer", prompt: "review", model: DEFAULT },
      undefined,
      undefined,
      {} as never,
    );
    expect(started.isError).toBeUndefined();
    expect(controller.start).toHaveBeenCalledTimes(1);
    expect(controller.start.mock.calls[0]![0]).not.toHaveProperty("model");
  });

  it("starts a run on a host's controller that declares supportsRunModel", async () => {
    const { tool, controller } = hostTool({
      supportsRunModel: true,
      records: true,
    });
    const started = await tool.execute(
      "call",
      { name: "reviewer", prompt: "review", model: "openai/gpt-6-luna" },
      undefined,
      undefined,
      {} as never,
    );
    expect(started.isError).toBeUndefined();
    expect(controller.start).toHaveBeenCalledWith(
      expect.objectContaining({ model: "openai/gpt-6-luna" }),
    );
    expect(text(started)).toContain(" on openai/gpt-6-luna ");
  });

  it("closes a run a controller declaring supportsRunModel started on the agent's own model, and fails the call", async () => {
    const { tool, controller, closed } = hostTool({ supportsRunModel: true });
    const refused = await tool.execute(
      "call",
      { name: "reviewer", prompt: "review", model: "openai/gpt-6-luna" },
      undefined,
      undefined,
      {} as never,
    );
    expect(controller.start).toHaveBeenCalledWith(
      expect.objectContaining({ model: "openai/gpt-6-luna" }),
    );
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain(
      "This host started run host-run-1 on its agent's own model",
    );
    expect(closed).toEqual(["host-run-1"]);
  });

  it("names each role's allowed models in its description", () => {
    const { tool } = inProcess();
    expect(tool.description).toContain(
      `reviewer: ${DEFAULT} (default), ${ALLOWED.join(", ")}`,
    );
    expect(tool.description).not.toContain("explorer: ");
  });
});

/** A Pi session on the Recipe whose child runners record the options they get. */
async function piSession() {
  const { root, recipeDir } = writeRecipe();
  const projectDir = join(root, "project");
  mkdirSync(projectDir);
  const runners: any[] = [];
  const createChildAgentRunner = vi.fn((opts: any) => {
    runners.push(opts);
    return {
      async start() {
        opts.onEvent?.({ type: "agent_start" });
      },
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
  pi.flagValues.set("agent", "lead");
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
  return { pi, agent, runners, createChildAgentRunner };
}

describe("the agent tool's model, in a Pi session", () => {
  it("gives the child runner the model, and records it in the run and its events", async () => {
    const session = await piSession();
    const started = await session.agent({
      name: "reviewer",
      prompt: "review",
      model: "google/gemini-3-pro",
      wait: true,
    });
    expect(session.runners[0].runModel).toEqual({
      model: "google/gemini-3-pro",
    });
    expect(text(started)).toContain(
      "(reviewer: reviewer) on google/gemini-3-pro [completed",
    );
    const event = session.pi.entries.find(
      (entry) => entry.customType === "agent_run_event",
    );
    expect(event?.data).toMatchObject({ model: "google/gemini-3-pro" });
    const status = await session.agent({
      action: "status",
      id: (started?.details as any)?.agent?.agent_run_id,
    });
    expect(text(status)).toContain(" on google/gemini-3-pro ");
  });

  it("refuses a model the agent does not allow, and starts no runner", async () => {
    const session = await piSession();
    const refused = await session.agent({
      name: "reviewer",
      prompt: "review",
      model: "acme/model-1",
    });
    expect(refused?.isError).toBe(true);
    expect(text(refused)).toContain(`it allows ${DEFAULT}`);
    expect(session.createChildAgentRunner).not.toHaveBeenCalled();
  });

  it("starts every batch row on the batch's model", async () => {
    const session = await piSession();
    const started = await session.agent({
      action: "batch",
      name: "reviewer",
      input: [
        { custom_id: "a", prompt: "go" },
        { custom_id: "b", prompt: "go" },
      ],
      model: "openai/gpt-6-luna",
      thinking_level: "max",
      wait: true,
    });
    expect(session.runners.map((runner) => runner.runModel)).toEqual([
      { model: "openai/gpt-6-luna", thinkingLevel: "max" },
      { model: "openai/gpt-6-luna", thinkingLevel: "max" },
    ]);
    expect(text(started)).toContain(
      "(reviewer on openai/gpt-6-luna (thinking max))",
    );
    // The same rows on the agent's own model are another batch, not a resume of these.
    const again = await session.agent({
      action: "batch",
      name: "reviewer",
      input: [
        { custom_id: "a", prompt: "go" },
        { custom_id: "b", prompt: "go" },
      ],
      wait: true,
    });
    expect((again?.details as any)?.batch?.batch_id).not.toBe(
      (started?.details as any)?.batch?.batch_id,
    );
    expect(session.runners).toHaveLength(4);
  });
});

describe("a run's model on a host that passes its own credentials", () => {
  /**
   * The default in-process controller, its children built by real Recipe
   * sessions on two faux providers, with the host's credential store.
   */
  async function hosted(providers: string[]) {
    const { recipeDir, workspaceDir } = writeRecipe({
      lead: "faux/faux-1",
      reviewer: ["faux/faux-1", "faux-b/faux-b-1"],
    });
    const primary = fauxProvider();
    const other = fauxProvider({
      provider: "faux-b",
      models: [{ id: "faux-b-1", reasoning: true }],
    });
    const thinking: Array<[string, unknown]> = [];
    primary.setResponses([
      (_context, options) => {
        thinking.push(["faux", options?.reasoning]);
        return fauxAssistantMessage("from faux");
      },
    ]);
    other.setResponses([
      (_context, options) => {
        thinking.push(["faux-b", options?.reasoning]);
        return fauxAssistantMessage("from faux-b");
      },
    ]);
    const credentials = new InMemoryCredentialStore();
    for (const provider of providers)
      await credentials.modify(provider, async () => ({
        type: "api_key",
        key: "host-key",
      }));
    const runs = createInProcessRunController({
      recipe: resolveRecipe({ recipeDir }),
      cwd: workspaceDir,
      env: cleanEnv(),
      credentials,
      sessionFactory: (options) =>
        createAgentSessionInternal({
          ...options,
          extensionFactories: [
            (pi) => pi.registerProvider(primary.provider),
            (pi) => pi.registerProvider(other.provider),
          ],
          settingsManager: SettingsManager.inMemory({
            retry: { enabled: false },
          }),
          mcpBindings: { servers: [] },
        }),
    });
    cleanups.push(() => runs.shutdown());
    return { runs, thinking };
  }

  it("runs the child on the model its caller chose, with the host's credential for it", async () => {
    const { runs, thinking } = await hosted(["faux", "faux-b"]);
    const run = await runs.start({
      name: "reviewer",
      prompt: "review",
      model: "faux-b/faux-b-1",
      thinkingLevel: "high",
    });
    const done = await runs.wait(run.agent_run_id);
    expect(done.status).toBe("completed");
    expect(done.output).toBe("from faux-b");
    expect(done.model).toBe("faux-b/faux-b-1");
    expect(thinking).toEqual([["faux-b", "high"]]);
  });

  it("runs the child on its ai.model without one", async () => {
    const { runs } = await hosted(["faux", "faux-b"]);
    const run = await runs.start({ name: "reviewer", prompt: "review" });
    const done = await runs.wait(run.agent_run_id);
    expect(done.output).toBe("from faux");
  });

  it("fails the run, naming the provider, when the host has no credential for the model", async () => {
    const { runs, thinking } = await hosted(["faux"]);
    const run = await runs.start({
      name: "reviewer",
      prompt: "review",
      model: "faux-b/faux-b-1",
    });
    const done = await runs.wait(run.agent_run_id);
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/No credential for model provider "faux-b"/);
    expect(thinking).toEqual([]);
  });
});

describe("a batch's model on a host's own controller", () => {
  /** Batches over a host's controller; its runner starts each row through the batch's controller. */
  function hostBatches(supportsRunModel: boolean) {
    const root = mkdtempSync(join(tmpdir(), "agent-run-model-batch-"));
    roots.push(root);
    const runs = new Map<string, AgentRunSummary>();
    const start = vi.fn(
      async (input: {
        label?: string;
        model?: string;
        thinkingLevel?: string;
      }) => {
        const run = {
          agent_run_id: `run-${input.label}`,
          invocation_name: "reviewer",
          agent_name: "reviewer",
          label: input.label ?? "a",
          prompt: "go",
          status: "completed",
          started_at: 0,
          completed_at: 1,
          last_activity_at: 1,
          ...(input.model ? { model: input.model } : {}),
          ...(input.thinkingLevel
            ? { thinking_level: input.thinkingLevel }
            : {}),
        } as AgentRunSummary;
        runs.set(run.agent_run_id, run);
        return run;
      },
    );
    const controller = {
      ...(supportsRunModel ? { supportsRunModel: true } : {}),
      list: () => [...runs.values()],
      get: (id: string) => runs.get(id) ?? null,
      start,
      close: async (id: string) => runs.get(id)!,
    } as unknown as AgentRunController;
    const runBatch = vi.fn(async (options: any) => {
      await options.controller.start({
        name: "reviewer",
        prompt: "go",
        label: "a",
      });
      return {
        completed: 1,
        failed: 0,
        already_completed: 0,
        not_started: 0,
        stopped: false,
        results: [],
      } as unknown as BatchOutcome;
    });
    const batches = createAgentBatches({
      controller,
      cwd: () => root,
      runBatch,
    });
    const request = {
      name: "reviewer",
      input: [{ custom_id: "a", prompt: "go" }],
      directory: join(root, "batch"),
    };
    return { batches, request, start, runBatch };
  }

  it("refuses a batch with a model or thinking_level before any row starts, without supportsRunModel", () => {
    const { batches, request, start, runBatch } = hostBatches(false);
    expect(() =>
      batches.start({ ...request, model: "openai/gpt-6-luna" }),
    ).toThrow(/cannot choose a run's model or thinking_level/);
    expect(() => batches.start({ ...request, thinkingLevel: "high" })).toThrow(
      /cannot choose a run's model or thinking_level/,
    );
    expect(runBatch).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("runs a batch without a model on a controller without supportsRunModel, as before", async () => {
    const { batches, request, start } = hostBatches(false);
    const started = batches.start(request);
    const done = await batches.settled(started.batch_id);
    expect(done.error).toBeUndefined();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![0]).not.toHaveProperty("model");
  });

  it("starts every row on the batch's model on a controller declaring supportsRunModel", async () => {
    const { batches, request, start } = hostBatches(true);
    const started = batches.start({
      ...request,
      model: "openai/gpt-6-luna",
      thinkingLevel: "high",
    });
    const done = await batches.settled(started.batch_id);
    expect(done.error).toBeUndefined();
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "openai/gpt-6-luna",
        thinkingLevel: "high",
      }),
    );
  });

  it("refuses the agent tool's batch call on a controller without supportsRunModel", async () => {
    const { batches, start, runBatch } = hostBatches(false);
    const { recipeDir } = writeRecipe();
    const recipe = resolveRecipe({ recipeDir });
    const tool = createAgentTool(
      { list: () => [], get: () => null } as unknown as AgentRunController,
      recipe.selectAgent("lead").subagents,
      { batches },
    );
    const refused = await tool.execute(
      "call",
      {
        action: "batch",
        name: "reviewer",
        input: [{ custom_id: "a", prompt: "go" }],
        model: "openai/gpt-6-luna",
      } as never,
      undefined,
      undefined,
      {} as never,
    );
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain(
      "cannot choose a run's model or thinking_level",
    );
    expect(runBatch).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});
