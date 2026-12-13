import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  type AgentToolResult,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { REVIEW_SKILL } from "../src/agent-tool/reviewer.js";
import { createRecipesExtension } from "../src/pi-extension.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";
import {
  installSlackRecipeConnector,
  SLACK_RECIPE_CHANNEL_PACKAGE,
} from "./helpers/recipe-connectors.js";

const CLOCK = {
  timeZone: "UTC",
  locale: "en-US",
  now: () => new Date("2026-11-09T12:00:00Z"),
};
// Every root prompt ends with the host rules: progress updates, then the date.

beforeEach(() => {});

function extensionContext(cwd: string, notify = vi.fn()) {
  return {
    cwd,
    hasUI: true,
    ui: { notify, setWidget: vi.fn() },
    modelRegistry: {
      find: vi.fn((provider: string, id: string) => ({ provider, id })),
      getApiKeyAndHeaders: vi.fn(async () => ({
        ok: true,
        apiKey: "test-key",
      })),
    },
  } as any;
}

/**
 * Starts the Recipes extension on `recipeDir`'s `main` agent, as `pi --recipe
 * <dir> --agent main` would in `projectDir`.
 */
async function startMainAgent(
  recipeDir: string,
  projectDir: string,
  env: NodeJS.ProcessEnv,
) {
  const notify = vi.fn();
  const ctx = extensionContext(projectDir, notify);
  const pi = createMockExtensionAPI();
  pi.flagValues.set("recipe", recipeDir);
  pi.flagValues.set("agent", "main");

  createRecipesExtension({ env })(pi);
  await pi.emitExtensionEvent(
    { type: "session_start", reason: "startup" } as any,
    ctx,
  );
  return { pi, notify, ctx };
}

/** Declares the required `partner-mcp` server from `mcp.json`. */
function writePartnerMcpPackage(recipeDir: string) {
  writeFileSync(
    join(recipeDir, "package.json"),
    `${JSON.stringify(
      {
        name: "demo",
        version: "1.0.0",
        pi: {
          agents: ["defs/*.yaml"],
          mcp: {
            manifests: ["mcp.json"],
            servers: [
              {
                id: "partner-mcp",
                required: true,
                tools: { include: ["get_value"] },
              },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

function writeRecipe(root: string) {
  const recipeDir = join(root, "recipe");
  mkdirSync(join(recipeDir, "defs"), { recursive: true });
  mkdirSync(join(recipeDir, "skills", "repo-index"), { recursive: true });
  mkdirSync(join(recipeDir, "prompts"), { recursive: true });
  writeFileSync(
    join(recipeDir, "package.json"),
    `${JSON.stringify(
      {
        name: "demo",
        version: "1.0.0",
        pi: {
          agents: ["defs/*.yaml"],
          skills: ["skills/**/SKILL.md"],
          prompts: ["prompts"],
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(recipeDir, "SYSTEM.md"), "Base recipe prompt");
  writeFileSync(
    join(recipeDir, "defs", "main.yaml"),
    [
      "name: main",
      "model:",
      "  name: openai/gpt-4.1",
      "  thinking_level: low",
      "tools:",
      "  - read",
      "  - bash",
      "skills:",
      "  - repo-index",
      "subagents:",
      "  - explorer",
      "system_instructions:",
      "  mode: append",
      "  content: Agent-specific prompt",
    ].join("\n"),
  );
  writeFileSync(
    join(recipeDir, "defs", "explorer.yaml"),
    [
      "name: explorer",
      "model:",
      "  name: openai/gpt-4.1",
      "  thinking_level: low",
      "tools: []",
      "system_instructions:",
      "  mode: append",
      "  content: Explorer prompt",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(recipeDir, "skills", "repo-index", "SKILL.md"),
    "---\ndescription: Index repo\n---\n",
  );
  writeFileSync(join(recipeDir, "prompts", "review.md"), "Review this\n");
  return recipeDir;
}

async function startWithFallbacks(keys: boolean[]) {
  const root = mkdtempSync(join(tmpdir(), "pi-recipe-model-fallbacks-"));
  const previousExitCode = process.exitCode;
  try {
    const recipeDir = writeRecipe(root);
    const agentPath = join(recipeDir, "defs", "main.yaml");
    writeFileSync(
      agentPath,
      readFileSync(agentPath, "utf8").replace(
        ["model:", "  name: openai/gpt-4.1", "  thinking_level: low"].join(
          "\n",
        ),
        [
          "ai:",
          "  model: openai/gpt-4.1",
          "  fallbacks: [anthropic/claude-sonnet-5-5]",
          "  thinking_level: low",
        ].join("\n"),
      ),
    );
    const projectDir = join(root, "project");
    mkdirSync(projectDir, { recursive: true });
    const notify = vi.fn();
    const pi = createMockExtensionAPI();
    pi.flagValues.set("recipe", recipeDir);
    pi.flagValues.set("agent", "main");
    const setModel = vi.fn();
    for (const ok of keys) setModel.mockResolvedValueOnce(ok);
    (pi as any).setModel = setModel;
    createRecipesExtension()(pi);
    await pi.emitExtensionEvent(
      { type: "session_start", reason: "startup" } as any,
      {
        ...extensionContext(projectDir, notify),
        abort: vi.fn(),
        mode: "json",
      },
    );
    return { setModel, notify };
  } finally {
    process.exitCode = previousExitCode;
    rmSync(root, { recursive: true, force: true });
  }
}

/** The `agent` tool's review skill, as Pi lists it, shaped like `like`. */
function reviewSkill(like: Skill): Skill {
  const text = readFileSync(REVIEW_SKILL, "utf8");
  const description = /^description: (.*)$/m.exec(text)![1]!;
  return { ...like, name: "review", description, filePath: REVIEW_SKILL };
}

describe("Recipes extension for Pi", () => {
  it("registers recipe launch flags", async () => {
    const pi = createMockExtensionAPI();
    createRecipesExtension()(pi);

    expect(pi.commands.has("recipe")).toBe(true);
    expect(pi.commands.has("recipe-resources")).toBe(false);
    expect(pi.flags.has("recipe")).toBe(true);
    expect(pi.flags.has("agent")).toBe(true);

    const results = await pi.emitExtensionEvent(
      {
        type: "resources_discover",
        cwd: process.cwd(),
        reason: "startup",
      } as any,
      extensionContext(process.cwd()),
    );
    expect(results).toEqual([{}]);
    expect(pi.activeTools).toEqual([]);
  });

  it("reports when recipe inspection commands run without an active recipe", async () => {
    const pi = createMockExtensionAPI();
    const notify = vi.fn();
    createRecipesExtension()(pi);

    await pi.commands
      .get("recipe")
      ?.handler("", extensionContext(process.cwd(), notify));

    expect(notify).toHaveBeenCalledWith(
      "No recipe is active. Launch Pi with --recipe <recipe>.",
      "info",
    );
  });

  it("ignores an inherited agent name when --recipe names another Recipe", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-nested-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      // A default agent, which a launch without an agent name selects.
      writeFileSync(
        join(recipeDir, "defs", "agent.yaml"),
        readFileSync(join(recipeDir, "defs", "main.yaml"), "utf8").replace(
          "name: main",
          "name: agent",
        ),
      );
      // What a shell command inherits from a parent session running another Recipe's `build` agent.
      const env: NodeJS.ProcessEnv = {
        PI_RECIPE_DIR: join(root, "parent-recipe"),
        PI_AGENT_NAME: "build",
      };
      const pi = createMockExtensionAPI();
      const notify = vi.fn();
      pi.flagValues.set("recipe", recipeDir);

      createRecipesExtension({ env })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(root, notify),
      );

      expect(env.PI_RECIPE_DIR).toBe(recipeDir);
      expect(env.PI_AGENT_NAME).toBe("agent");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps an inherited agent name for the Recipe it came with", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-same-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      const env: NodeJS.ProcessEnv = {
        PI_RECIPE_DIR: recipeDir,
        PI_AGENT_NAME: "explorer",
      };
      const pi = createMockExtensionAPI();
      const notify = vi.fn();
      pi.flagValues.set("recipe", recipeDir);

      createRecipesExtension({ env })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(root, notify),
      );

      expect(env.PI_AGENT_NAME).toBe("explorer");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not reuse exported resolved values as later launch inputs", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-inputs-"));
    try {
      const recipeDir = writeRecipe(root);
      const env: NodeJS.ProcessEnv = {
        PI_RECIPE_DIR: recipeDir,
        PI_AGENT_NAME: "explorer",
      };
      const pi = createMockExtensionAPI();
      const notify = vi.fn();
      const ctx = extensionContext(root, notify);
      pi.flagValues.set("agent", "main");

      createRecipesExtension({ env })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );
      expect(env.PI_AGENT_NAME).toBe("main");

      pi.flagValues.delete("agent");
      notify.mockClear();
      await pi.commands.get("recipe")?.handler("", ctx);

      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Agent: explorer"),
        "info",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a friendly message when the selected recipe is missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-missing-"));
    try {
      const pi = createMockExtensionAPI();
      const notify = vi.fn();
      const ctx = extensionContext(root, notify);
      pi.flagValues.set("recipe", "missing-recipe");

      createRecipesExtension()(pi);
      await expect(
        pi.emitExtensionEvent(
          { type: "session_start", reason: "startup" } as any,
          ctx,
        ),
      ).resolves.toEqual([undefined]);

      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining('Recipe "missing-recipe" was not found.'),
        "warning",
      );
      const message = notify.mock.calls[0]?.[0] as string;
      expect(message).toContain("Pass a local Recipe directory");
      expect(message).toContain("pi --recipe <recipe>");
      expect(message).not.toContain("RecipePackageError");
      expect(message).not.toContain("at ");
      expect(pi.activeTools).toEqual([]);

      const abort = vi.fn();
      await pi.emitExtensionEvent({ type: "agent_start" } as any, {
        ...ctx,
        abort,
      });
      expect(abort).toHaveBeenCalledOnce();

      const resourceResults = await pi.emitExtensionEvent(
        { type: "resources_discover", cwd: root, reason: "startup" } as any,
        ctx,
      );
      expect(resourceResults).toEqual([{}]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts agents that omit empty skills and subagents", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-invalid-agent-"));
    try {
      const recipeDir = join(root, "recipe");
      mkdirSync(join(recipeDir, "agents"), { recursive: true });
      writeFileSync(
        join(recipeDir, "package.json"),
        `${JSON.stringify(
          {
            name: "invalid-agent-recipe",
            version: "1.0.0",
            pi: {
              agents: ["agents/*.yaml"],
            },
          },
          null,
          2,
        )}\n`,
      );
      writeFileSync(
        join(recipeDir, "agents", "agent.yaml"),
        [
          "name: agent",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools: []",
          "system_instructions:",
          "  mode: append",
          "  content: Main instructions",
          "",
        ].join("\n"),
      );
      const pi = createMockExtensionAPI();
      const notify = vi.fn();
      const ctx = extensionContext(root, notify);
      pi.flagValues.set("recipe", recipeDir);

      createRecipesExtension({ env: {} })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      expect(notify).not.toHaveBeenCalledWith(
        expect.stringContaining("has invalid agents"),
        "warning",
      );
      expect(pi.sessionName).toBe("invalid-agent-recipe@1.0.0 agent:agent");
      expect(pi.activeTools).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not reject an MCP agent that uses a custom shell wrapper", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-mcp-shell-"));
    try {
      const recipeDir = join(root, "recipe");
      mkdirSync(join(recipeDir, "agents"), { recursive: true });
      writeFileSync(
        join(recipeDir, "package.json"),
        `${JSON.stringify({
          name: "mcp-shell-recipe",
          version: "1.0.0",
          pi: {
            agents: ["agents/*.yaml"],
            mcp: {
              servers: [{ id: "talent", tools: { include: ["search"] } }],
            },
          },
        })}\n`,
      );
      writeFileSync(
        join(recipeDir, "agents", "agent.yaml"),
        [
          "name: agent",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - shell",
          "mcp:",
          "  mode: cli",
          "  servers:",
          "    talent:",
          "      include:",
          "        - search",
          "skills: []",
          "subagents: []",
          "system_instructions:",
          "  mode: append",
          "  content: Main instructions",
          "",
        ].join("\n"),
      );
      const pi = createMockExtensionAPI();
      const notify = vi.fn();
      pi.flagValues.set("recipe", recipeDir);
      createRecipesExtension({ env: {} })(pi);

      const options: Record<string, unknown> = {};
      const promptResults = await pi.emitExtensionEvent(
        {
          type: "before_agent_start",
          prompt: "hello",
          systemPrompt: "Default Pi prompt",
          systemPromptOptions: options,
        } as any,
        extensionContext(root, notify),
      );

      // Not forced: Pi renders its prompt, with the instructions after it.
      expect(promptResults).toEqual([{}]);
      expect(options.customPrompt).toBeUndefined();
      expect(options.appendSystemPrompt).toBe("Main instructions");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("configures the launched session from a recipe folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const notify = vi.fn();
      const ctx = extensionContext(projectDir, notify);
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");

      createRecipesExtension({ clock: CLOCK })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      expect(pi.sessionName).toBe("demo@1.0.0 agent:main");
      expect(pi.model).toEqual({ provider: "openai", id: "gpt-4.1" });
      expect(pi.thinkingLevel).toBe("low");
      expect(pi.activeTools.sort()).toEqual(["agent", "bash", "read"]);
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Recipe: demo@1.0.0"),
        "info",
      );

      const resourceResults = await pi.emitExtensionEvent(
        {
          type: "resources_discover",
          cwd: projectDir,
          reason: "startup",
        } as any,
        ctx,
      );
      expect(resourceResults).toEqual([
        expect.objectContaining({
          skillPaths: [join(recipeDir, "skills", "repo-index", "SKILL.md")],
          promptPaths: [join(recipeDir, "prompts")],
        }),
      ]);

      const options: Record<string, unknown> = {
        appendSystemPrompt: "Pi's APPEND_SYSTEM.md",
        contextFiles: [{ path: "AGENTS.md", content: "Project rules" }],
      };
      const promptResults = await pi.emitExtensionEvent(
        {
          type: "before_agent_start",
          prompt: "hello",
          systemPrompt: "Default Pi prompt",
          systemPromptOptions: options,
        } as any,
        ctx,
      );
      expect(promptResults).toEqual([{}]);
      expect(options).toMatchObject({
        customPrompt: `Base recipe prompt\n\nAgent-specific prompt`,
        appendSystemPrompt: "",
        contextFiles: [],
      });

      await pi.commands.get("recipe")?.handler("", ctx as any);
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Name: demo@1.0.0"),
        "info",
      );
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Agent: main"),
        "info",
      );
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Active recipe tools:"),
        "info",
      );
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("  - bash"),
        "info",
      );
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("  - read"),
        "info",
      );
      const recipeMessage = notify.mock.calls
        .map((call) => call[0])
        .find(
          (message): message is string =>
            typeof message === "string" && message.includes("Active Recipe"),
        );
      expect(recipeMessage).not.toContain(
        join(recipeDir, "skills", "repo-index", "SKILL.md"),
      );
      expect(recipeMessage).not.toContain(join(recipeDir, "prompts"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers declared connector tools without a Recipe extension", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-connectors-"));
    try {
      const recipeDir = writeRecipe(root);
      const pkg = JSON.parse(
        readFileSync(join(recipeDir, "package.json"), "utf8"),
      );
      pkg.pi.channels = [{ provider: "slack" }];
      pkg.dependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "0.1.0" };
      writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));
      installSlackRecipeConnector(recipeDir);
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "tools:",
          "  - channels",
          "",
        ].join("\n"),
      );

      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension({
        env: {
          INTROSPECTION_TASK_CHANNEL_PROVIDER: "slack",
          INTROSPECTION_TASK_CHANNEL_ID: "C_CONFIGURED",
        },
      })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(root),
      );

      expect([...pi.tools.keys()].sort()).toEqual(["agent", "channels"]);
      expect(pi.activeTools.sort()).toEqual(["channels"]);
      expect(pi.activeTools).toContain("channels");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts instead of falling back when the recipe model has no credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-model-auth-"));
    const previousExitCode = process.exitCode;
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const notify = vi.fn();
      const abort = vi.fn();
      const ctx = {
        ...extensionContext(projectDir, notify),
        abort,
        mode: "json",
      };
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      (pi as any).setModel = vi.fn().mockResolvedValue(false);

      createRecipesExtension()(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      expect(pi.activeTools).toEqual([]);
      expect(notify).toHaveBeenCalledWith(
        "Recipe session cannot start: Recipe model has no configured API key: openai/gpt-4.1",
        "warning",
      );
      expect(process.exitCode).toBe(1);
      await pi.emitExtensionEvent({ type: "agent_start" } as any, ctx);
      expect(abort).toHaveBeenCalledOnce();
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    [[false, true], "anthropic/claude-sonnet-5-5"],
    [[true], "openai/gpt-4.1"],
  ])(
    "starts on the first of ai.model and ai.fallbacks with credentials (%j)",
    async (keys, expected) => {
      const { setModel, notify } = await startWithFallbacks(keys);
      const [last] = setModel.mock.calls.at(-1)!;
      expect(`${last.provider}/${last.id}`).toBe(expected);
      expect(setModel).toHaveBeenCalledTimes(keys.length);
      expect(notify).not.toHaveBeenCalledWith(
        expect.stringContaining("cannot start"),
        "warning",
      );
    },
  );

  it("names the model and its fallbacks when none has credentials", async () => {
    const { notify } = await startWithFallbacks([false, false]);
    expect(notify).toHaveBeenCalledWith(
      "Recipe session cannot start: Recipe model has no configured API key: openai/gpt-4.1; none of its fallbacks can start either: anthropic/claude-sonnet-5-5",
      "warning",
    );
  });

  it.each([
    ["json", true],
    ["print", true],
    ["interactive", false],
  ])(
    "in %s mode, writing the failure reason to stderr is %s",
    async (mode, written) => {
      const root = mkdtempSync(join(tmpdir(), "pi-recipe-failure-reason-"));
      const previousExitCode = process.exitCode;
      const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      try {
        const recipeDir = writeRecipe(root);
        const projectDir = join(root, "project");
        mkdirSync(projectDir, { recursive: true });
        const ctx = {
          ...extensionContext(projectDir, vi.fn()),
          abort: vi.fn(),
          mode,
        };
        const pi = createMockExtensionAPI();
        pi.flagValues.set("recipe", recipeDir);
        pi.flagValues.set("agent", "main");
        (pi as any).setModel = vi.fn().mockResolvedValue(false);

        createRecipesExtension()(pi);
        await pi.emitExtensionEvent(
          { type: "session_start", reason: "startup" } as any,
          ctx,
        );

        // The agent is aborted at start, so in a headless run this line is the
        // only place the caller can read why.
        const reason =
          "Recipe session cannot start: Recipe model has no configured API key: openai/gpt-4.1\n";
        expect(stderr.mock.calls.some(([chunk]) => chunk === reason)).toBe(
          written,
        );
      } finally {
        stderr.mockRestore();
        process.exitCode = previousExitCode;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("fails closed when Pi cannot apply authored request or session configuration", async () => {
    const root = mkdtempSync(
      join(tmpdir(), "pi-recipe-unsupported-ai-session-"),
    );
    const previousExitCode = process.exitCode;
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "ai:",
          "  model: openai/gpt-4.1",
          "  options:",
          "    max_tokens: 4096",
          "session:",
          "  tool_execution: parallel",
          "tools: [read]",
        ].join("\n"),
      );
      const notify = vi.fn();
      const abort = vi.fn();
      const ctx = {
        ...extensionContext(projectDir, notify),
        abort,
        mode: "json",
      };
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");

      createRecipesExtension()(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      expect(pi.activeTools).toEqual([]);
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining(
          "Pi's extension API cannot apply Recipe ai.options (or legacy model request options) and session",
        ),
        "warning",
      );
      expect(process.exitCode).toBe(1);
      await pi.emitExtensionEvent({ type: "agent_start" } as any, ctx);
      expect(abort).toHaveBeenCalledOnce();
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies Anthropic context management through Pi's payload hook", async () => {
    const root = mkdtempSync(
      join(tmpdir(), "pi-recipe-unsupported-anthropic-context-"),
    );
    const previousExitCode = process.exitCode;
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "ai:",
          "  model: anthropic/claude-haiku-5-5",
          "  providers:",
          "    anthropic:",
          "      context_management:",
          "        edits: []",
          "tools: [read]",
        ].join("\n"),
      );
      const notify = vi.fn();
      const ctx = extensionContext(projectDir, notify);
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");

      createRecipesExtension()(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      expect(pi.activeTools).toEqual(["read"]);
      const results = await pi.emitExtensionEvent(
        {
          type: "before_provider_request",
          payload: { model: "claude" },
        } as any,
        {
          ...ctx,
          model: { provider: "anthropic", api: "anthropic-messages" },
        },
      );
      expect(results).toContainEqual({
        model: "claude",
        context_management: { edits: [] },
      });
      expect(process.exitCode).toBe(previousExitCode);
    } finally {
      process.exitCode = previousExitCode;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies Vercel AI Gateway routing through Pi's payload hook", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-vercel-routing-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "ai:",
          "  model: vercel-ai-gateway/anthropic/claude-sonnet-5",
          "  providers:",
          "    vercel_ai_gateway:",
          "      routing:",
          "        order: [anthropic, bedrock]",
          "        only: [anthropic, bedrock]",
          "        sort: cost",
          "tools: [read]",
        ].join("\n"),
      );
      const ctx = extensionContext(projectDir);
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");

      createRecipesExtension()(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      expect(pi.activeTools).toEqual(["read"]);
      const results = await pi.emitExtensionEvent(
        {
          type: "before_provider_request",
          payload: {
            providerOptions: { gateway: { caching: "auto" } },
          },
        } as any,
        {
          ...ctx,
          model: {
            provider: "vercel-ai-gateway",
            api: "anthropic-messages",
          },
        },
      );
      expect(results).toContainEqual({
        providerOptions: {
          gateway: {
            caching: "auto",
            order: ["anthropic", "bedrock"],
            only: ["anthropic", "bedrock"],
            sort: "cost",
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats an omitted subagents list as no visible subagents", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-empty-subagents-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - read",
          "system_instructions:",
          "  mode: append",
          "  content: Agent-specific prompt",
        ].join("\n"),
      );
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");

      createRecipesExtension()(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(projectDir),
      );

      expect(pi.activeTools).toEqual(["read"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enables declared subagents when a named agent is invoked directly", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-direct-named-agent-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "explorer.yaml"),
        [
          "name: explorer",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - read",
          "subagents:",
          "  - researcher",
          "system_instructions:",
          "  mode: append",
          "  content: Explorer prompt",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "defs", "researcher.yaml"),
        [
          "name: researcher",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - read",
          "system_instructions:",
          "  mode: append",
          "  content: Researcher prompt",
        ].join("\n"),
      );
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "explorer");

      createRecipesExtension()(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(projectDir),
      );

      expect(pi.activeTools.sort()).toEqual(["agent", "read"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("materializes a static MCP session for CLI-only use", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-mcp-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - bash",
          "mcp:",
          "  mode: cli",
          "  servers:",
          "    partner-mcp:",
          "      include:",
          "        - get_value",
          "skills: []",
          "subagents: []",
          "system_instructions:",
          "  mode: append",
          "  content: Agent-specific prompt",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "mcp.json"),
        JSON.stringify(
          {
            servers: [
              {
                id: "partner-mcp",
                name: "Partner MCP",
                host: "host.docker.internal",
                base_url: "http://host.docker.internal:3200/api/mcp",
                transport: "streamable_http",
                tools: [
                  {
                    name: "get_value",
                    description: "Read a value.",
                    input_schema: {
                      type: "object",
                      properties: { key: { type: "string" } },
                    },
                  },
                  { name: "set_value", description: "Store a value." },
                ],
              },
            ],
          },
          null,
          2,
        ),
      );
      writePartnerMcpPackage(recipeDir);
      const env: NodeJS.ProcessEnv = {};
      const { pi, notify, ctx } = await startMainAgent(
        recipeDir,
        projectDir,
        env,
      );

      expect(pi.activeTools.sort()).toEqual(["bash"]);
      expect(pi.tools.has("mcp")).toBe(false);
      expect(notify).toHaveBeenCalledWith(
        "Recipe MCP: 1 server(s) configured; runtime warming in background",
        "info",
      );
      expect(env.PI_RECIPES_MCP_SESSION).toBe(
        join(projectDir, ".pi", "mcp-session.json"),
      );
      expect(env.PI_RECIPES_MCP_BIN_DIR).toBe(join(projectDir, ".pi", "bin"));
      expect(env.PI_RECIPE_DIR).toBe(recipeDir);
      expect(env.PI_AGENT_NAME).toBe("main");
      expect(env.PATH?.split(delimiter)[0]).toBe(
        join(projectDir, ".pi", "bin"),
      );
      expect(existsSync(join(projectDir, ".pi", "bin", "mcp"))).toBe(true);
      const materialized = JSON.parse(
        readFileSync(env.PI_RECIPES_MCP_SESSION!, "utf8"),
      );
      expect(
        materialized.servers[0].catalog.map(
          (tool: { name: string }) => tool.name,
        ),
      ).toEqual(["get_value"]);
      await pi.emitExtensionEvent({ type: "session_shutdown" } as any, ctx);
      expect(env.PI_RECIPE_DIR).toBeUndefined();
      expect(env.PI_AGENT_NAME).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not grant the root session a visible child's MCP policy", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-child-mcp-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "explorer.yaml"),
        [
          "name: explorer",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - bash",
          "mcp:",
          "  mode: cli",
          "  servers:",
          "    partner-mcp:",
          "      include:",
          "        - get_value",
          "skills: []",
          "subagents: []",
          "system_instructions:",
          "  mode: append",
          "  content: Explorer prompt",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "mcp.json"),
        JSON.stringify({
          servers: [
            {
              id: "partner-mcp",
              base_url: "http://host.docker.internal:3200/api/mcp",
              tools: [
                { name: "get_value", description: "Read a value." },
                { name: "set_value", description: "Store a value." },
              ],
            },
          ],
        }),
      );
      writePartnerMcpPackage(recipeDir);
      const env: NodeJS.ProcessEnv = {};
      const { notify } = await startMainAgent(recipeDir, projectDir, env);

      expect(env.PI_RECIPES_MCP_BIN_DIR).toBeUndefined();
      expect(env.PI_RECIPES_MCP_SESSION).toBeUndefined();
      expect(notify).not.toHaveBeenCalledWith(
        expect.stringContaining("server(s) configured"),
        "info",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips MCP discovery when no active recipe agent opts into MCP", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-no-mcp-"));
    const originalFetch = globalThis.fetch;
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      const staleManifest = join(projectDir, ".pi", "mcp-session.json");
      writeFileSync(staleManifest, JSON.stringify({ version: 1, servers: [] }));
      const env: NodeJS.ProcessEnv = {
        PI_RECIPES_MCP_SESSION: staleManifest,
      };
      const fetchImpl = vi.fn(
        async () =>
          new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
            {
              headers: { "content-type": "application/json" },
            },
          ),
      ) as unknown as typeof fetch;
      globalThis.fetch = fetchImpl;
      const { notify } = await startMainAgent(recipeDir, projectDir, env);

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(env.PI_RECIPES_MCP_SESSION).toBeUndefined();
      expect(existsSync(staleManifest)).toBe(false);
      expect(notify).not.toHaveBeenCalledWith(
        expect.stringContaining("Recipe MCP:"),
        expect.any(String),
      );
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("installs the session MCP CLI when an optional endpoint is unbound", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-mcp-empty-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - bash",
          "mcp:",
          "  mode: cli",
          "  servers:",
          "    slack:",
          "      include:",
          "        - slack_list_threads",
          "skills: []",
          "subagents: []",
          "system_instructions:",
          "  mode: append",
          "  content: Agent-specific prompt",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "package.json"),
        `${JSON.stringify(
          {
            name: "demo",
            version: "1.0.0",
            pi: {
              agents: ["defs/*.yaml"],
              mcp: {
                servers: [
                  {
                    id: "slack",
                    required: false,
                    tools: { include: ["slack_list_threads"] },
                  },
                ],
              },
            },
          },
          null,
          2,
        )}\n`,
      );
      const env: NodeJS.ProcessEnv = {};
      const { pi, notify } = await startMainAgent(recipeDir, projectDir, env);

      expect(pi.activeTools.sort()).toEqual(["bash"]);
      expect(env.PI_RECIPES_MCP_BIN_DIR).toBe(join(projectDir, ".pi", "bin"));
      expect(env.PATH?.split(delimiter)[0]).toBe(
        join(projectDir, ".pi", "bin"),
      );
      expect(existsSync(join(projectDir, ".pi", "bin", "mcp"))).toBe(true);
      expect(env.PI_RECIPES_MCP_SESSION).toBe(
        join(projectDir, ".pi", "mcp-session.json"),
      );
      expect(notify).not.toHaveBeenCalledWith(
        expect.stringContaining("Recipe MCP:"),
        "info",
      );
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("Recipe MCP: no servers are available"),
        "warning",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reloads recipe state through the recipe command", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-reload-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const notify = vi.fn();
      const reload = vi.fn();
      const waitForIdle = vi.fn();
      const ctx = {
        ...extensionContext(projectDir, notify),
        reload,
        waitForIdle,
      } as any;
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");

      createRecipesExtension()(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      mkdirSync(join(recipeDir, "skills", "new-skill"), { recursive: true });
      writeFileSync(
        join(recipeDir, "skills", "new-skill", "SKILL.md"),
        "---\ndescription: New\n---\n",
      );
      writeFileSync(
        join(recipeDir, "package.json"),
        `${JSON.stringify(
          {
            name: "demo",
            version: "1.0.0",
            pi: {
              agents: ["defs/*.yaml"],
              skills: ["skills/new-skill/SKILL.md"],
            },
          },
          null,
          2,
        )}\n`,
      );
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - read",
          "  - bash",
          "skills:",
          "  - new-skill",
          "subagents:",
          "  - explorer",
          "system_instructions:",
          "  mode: append",
          "  content: Agent-specific prompt",
        ].join("\n"),
      );

      await pi.commands.get("recipe")?.handler("reload", ctx);

      expect(waitForIdle).toHaveBeenCalled();
      expect(reload).toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(
        "Reloading recipe demo@1.0.0",
        "info",
      );
      // The ctx is stale once the reload resolves: the notice comes first.
      expect(notify.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        reload.mock.invocationCallOrder[0]!,
      );

      const resourceResults = await pi.emitExtensionEvent(
        {
          type: "resources_discover",
          cwd: projectDir,
          reason: "reload",
        } as any,
        ctx,
      );
      expect(resourceResults).toEqual([
        expect.objectContaining({
          skillPaths: [join(recipeDir, "skills", "new-skill", "SKILL.md")],
        }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses only agent system instructions when they replace the recipe prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools: []",
          "skills: []",
          "subagents: []",
          "system_instructions:",
          "  mode: replace",
          "  content: Agent replacement prompt",
        ].join("\n"),
      );
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");

      createRecipesExtension({ clock: CLOCK })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(projectDir),
      );

      const options: Record<string, unknown> = {};
      const promptResults = await pi.emitExtensionEvent(
        {
          type: "before_agent_start",
          prompt: "hello",
          systemPrompt: "Default Pi prompt",
          systemPromptOptions: options,
        } as any,
        extensionContext(projectDir),
      );
      expect(promptResults).toEqual([{}]);
      expect(options.customPrompt).toBe("Agent replacement prompt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("offers the Recipe's skills when SYSTEM.md replaces Pi's prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-skills-prompt-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const skillPath = join(recipeDir, "skills", "repo-index", "SKILL.md");
      const skills: Skill[] = [
        {
          name: "repo-index",
          description: "Index repo",
          filePath: skillPath,
          baseDir: join(recipeDir, "skills", "repo-index"),
          disableModelInvocation: false,
          sourceInfo: {
            path: skillPath,
            source: "recipe",
            scope: "project",
            origin: "package",
          },
        },
      ];
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension({ clock: CLOCK })(pi);

      const options: Record<string, unknown> = {
        skills,
        selectedTools: ["read", "bash"],
      };
      const promptResults = await pi.emitExtensionEvent(
        {
          type: "before_agent_start",
          prompt: "hello",
          systemPrompt: "Default Pi prompt",
          systemPromptOptions: options,
        } as any,
        extensionContext(projectDir),
      );

      // Pi renders the skills section from these options after the preamble.
      // `main` has subagents, so the `agent` tool's review skill comes too.
      expect(promptResults).toEqual([{}]);
      expect(options.customPrompt).toBe(
        `Base recipe prompt\n\nAgent-specific prompt`,
      );
      expect(
        (options.skills as Skill[]).map((skill) => skill.filePath),
      ).toEqual(
        [...skills, reviewSkill(skills[0]!)].map((skill) => skill.filePath),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps Pi's prompt and adds the instructions when the recipe has no SYSTEM.md", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-skills-prompt-"));
    try {
      const recipeDir = writeRecipe(root);
      rmSync(join(recipeDir, "SYSTEM.md"));
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const skillPath = join(recipeDir, "skills", "repo-index", "SKILL.md");
      const skills: Skill[] = [
        {
          name: "repo-index",
          description: "Index repo",
          filePath: skillPath,
          baseDir: join(recipeDir, "skills", "repo-index"),
          disableModelInvocation: false,
          sourceInfo: {
            path: skillPath,
            source: "recipe",
            scope: "project",
            origin: "package",
          },
        },
      ];
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension({ clock: CLOCK })(pi);

      const options: Record<string, unknown> = {
        skills,
        selectedTools: ["read"],
      };
      const promptResults = await pi.emitExtensionEvent(
        {
          type: "before_agent_start",
          prompt: "hello",
          systemPrompt: "Default Pi prompt",
          systemPromptOptions: options,
        } as any,
        extensionContext(projectDir),
      );

      expect(promptResults).toEqual([{}]);
      expect(options.customPrompt).toBeUndefined();
      expect(options.appendSystemPrompt).toBe("Agent-specific prompt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads recipe extensions before selecting active recipe tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      mkdirSync(join(recipeDir, "extensions"), { recursive: true });
      mkdirSync(join(recipeDir, "node_modules", "recipe-test-dep"), {
        recursive: true,
      });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - setup_git",
          "skills: []",
          "subagents: []",
          "system_instructions:",
          "  mode: append",
          "  content: Main instructions",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "extensions", "a-setup-git.ts"),
        [
          "import { defineTool } from '@earendil-works/pi-coding-agent';",
          "import { askUserQuestion } from '@introspection-ai/recipes/interactions';",
          "import { Type } from 'typebox';",
          "import dep from 'recipe-test-dep';",
          "export default (pi) => {",
          "  if (dep.value !== 'loaded') throw new Error('recipe dependency did not load');",
          "  if (typeof defineTool !== 'function') throw new Error('pi-coding-agent did not load');",
          "  if (typeof askUserQuestion !== 'function') throw new Error('recipes interactions did not load');",
          "  if (typeof Type.Object !== 'function') throw new Error('typebox did not load');",
          "  pi.registerTool({",
          "    name: 'setup_git',",
          "    label: 'Setup git',",
          "    description: 'Prepare git auth',",
          "    parameters: { type: 'object', properties: {}, additionalProperties: false },",
          "    async execute() {",
          "      return { content: [{ type: 'text', text: 'ok' }], details: {} };",
          "    },",
          "  });",
          "};",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "extensions", "z-optional-runtime.ts"),
        "export default () => { throw new Error('runtime-only extension unavailable'); };\n",
      );
      writeFileSync(
        join(recipeDir, "node_modules", "recipe-test-dep", "package.json"),
        JSON.stringify({
          name: "recipe-test-dep",
          version: "1.0.0",
          main: "index.js",
        }),
      );
      writeFileSync(
        join(recipeDir, "node_modules", "recipe-test-dep", "index.js"),
        "module.exports = { value: 'loaded' };\n",
      );
      writeFileSync(
        join(recipeDir, "package.json"),
        `${JSON.stringify(
          {
            name: "demo",
            version: "1.0.0",
            pi: {
              agents: ["defs/*.yaml"],
              extensions: ["extensions/*.ts"],
            },
          },
          null,
          2,
        )}\n`,
      );
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension()(pi);
      const notify = vi.fn();

      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(join(root, "project"), notify),
      );

      expect(pi.tools.has("setup_git")).toBe(true);
      expect(pi.activeTools).toEqual([]);
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("extension startup failed"),
        "warning",
      );
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "new" } as any,
        extensionContext(join(root, "project"), notify),
      );
      expect(notify).not.toHaveBeenCalledWith(
        expect.stringContaining('registration "setup_git" conflicts'),
        "warning",
      );
      expect(pi.activeTools).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads the complete ordered package extension closure", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      mkdirSync(join(recipeDir, "extensions"), { recursive: true });
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "  thinking_level: low",
          "tools:",
          "  - setup_git",
          "skills: []",
          "subagents: []",
          "system_instructions:",
          "  mode: append",
          "  content: Main instructions",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "extensions", "setup-git.ts"),
        [
          "export default (pi) => {",
          "  pi.registerTool({",
          "    name: 'setup_git',",
          "    label: 'Setup git',",
          "    description: 'Prepare git auth',",
          "    parameters: { type: 'object', properties: {}, additionalProperties: false },",
          "    async execute() {",
          "      return { content: [{ type: 'text', text: 'ok' }], details: {} };",
          "    },",
          "  });",
          "};",
        ].join("\n"),
      );
      writeFileSync(
        join(recipeDir, "extensions", "optional-runtime.ts"),
        "export default () => {};\n",
      );
      writeFileSync(
        join(recipeDir, "package.json"),
        `${JSON.stringify(
          {
            name: "demo",
            version: "1.0.0",
            pi: {
              agents: ["defs/*.yaml"],
              extensions: [
                "extensions/setup-git.ts",
                "extensions/optional-runtime.ts",
              ],
            },
          },
          null,
          2,
        )}\n`,
      );
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension()(pi);
      const notify = vi.fn();

      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(join(root, "project"), notify),
      );

      expect(pi.tools.has("setup_git")).toBe(true);
      expect(pi.activeTools.sort()).toEqual(["setup_git"]);
      expect(notify).toHaveBeenCalledWith(
        "Recipe extensions: 2/2 loaded",
        "info",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers the built-in ask_user_question tool only when the agent lists it", async () => {
    for (const [tools, expected] of [
      ["[read, ask_user_question]", true],
      ["[read]", false],
    ] as const) {
      const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
      try {
        const recipeDir = writeRecipe(root);
        writeFileSync(
          join(recipeDir, "defs", "main.yaml"),
          [
            "name: main",
            "model:",
            "  name: openai/gpt-4.1",
            `tools: ${tools}`,
          ].join("\n"),
        );
        const pi = createMockExtensionAPI();
        pi.flagValues.set("recipe", recipeDir);
        pi.flagValues.set("agent", "main");
        createRecipesExtension()(pi);

        await pi.emitExtensionEvent(
          { type: "session_start", reason: "startup" } as any,
          extensionContext(join(root, "project"), vi.fn()),
        );

        expect(pi.tools.has("ask_user_question")).toBe(expected);
        expect(pi.activeTools.includes("ask_user_question")).toBe(expected);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("registers the built-in show_artifact tool and /recipe view only when the agent lists it", async () => {
    for (const [tools, expected] of [
      ["[read, show_artifact]", true],
      ["[read]", false],
    ] as const) {
      const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
      try {
        const recipeDir = writeRecipe(root);
        writeFileSync(
          join(recipeDir, "defs", "main.yaml"),
          [
            "name: main",
            "model:",
            "  name: openai/gpt-4.1",
            `tools: ${tools}`,
          ].join("\n"),
        );
        const pi = createMockExtensionAPI();
        pi.flagValues.set("recipe", recipeDir);
        pi.flagValues.set("agent", "main");
        createRecipesExtension()(pi);

        await pi.emitExtensionEvent(
          { type: "session_start", reason: "startup" } as any,
          extensionContext(join(root, "project"), vi.fn()),
        );

        expect(pi.tools.has("show_artifact")).toBe(expected);
        expect(pi.activeTools.includes("show_artifact")).toBe(expected);
        expect(pi.commands.has("view")).toBe(false);
        const notify = vi.fn();
        await pi.commands
          .get("recipe")!
          .handler("bogus", extensionContext(join(root, "project"), notify));
        expect(String(notify.mock.calls[0]?.[0])).toContain(
          expected ? "[reload|view]" : "[reload]",
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("gives ask_user_question the extension's environment, not process.env", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "tools: [ask_user_question]",
        ].join("\n"),
      );
      expect(process.env.PI_INTERRUPT_RESUME).toBeUndefined();
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension({
        env: { ...process.env, PI_INTERRUPT_RESUME: "1" },
      })(pi);

      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(join(root, "project"), vi.fn()),
      );

      const result = await pi.tools.get("ask_user_question")!.execute(
        "call-1",
        {
          questions: [
            {
              question: "Which region should we deploy to?",
              header: "Region",
              options: [{ label: "Sydney" }, { label: "Oregon" }],
            },
          ],
        },
        undefined,
        undefined,
        { hasUI: false, mode: "print" } as any,
      );
      expect(result.details.interrupt.outcome).toEqual({
        type: "awaiting_user",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when an agent requests an unavailable tool", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "tools: [missing_tool]",
        ].join("\n"),
      );
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension()(pi);
      const notify = vi.fn();

      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(join(root, "project"), notify),
      );

      expect(pi.activeTools).toEqual([]);
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining(
          'Recipe agent "main" declares unavailable tool(s): missing_tool',
        ),
        "warning",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves out a tool include: ["*"] selects that the host does not offer', async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      const manifestPath = join(recipeDir, "package.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.pi.search = [{ provider: "brave" }];
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      writeFileSync(
        join(recipeDir, "defs", "main.yaml"),
        [
          "name: main",
          "model:",
          "  name: openai/gpt-4.1",
          "tools:",
          '  include: ["*"]',
        ].join("\n"),
      );
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      createRecipesExtension()(pi);
      const notify = vi.fn();

      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        extensionContext(join(root, "project"), notify),
      );

      expect(notify).not.toHaveBeenCalledWith(
        expect.stringContaining("declares unavailable tool(s)"),
        "warning",
      );
      expect(pi.activeTools).toEqual(expect.arrayContaining(["read", "bash"]));
      expect(pi.activeTools).not.toContain("web_search");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("streams recipe agent prompt and output through tool updates", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-launch-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });

      const createChildAgentRunner = vi.fn((opts: any = {}) => {
        return {
          async start() {
            return undefined;
          },
          async prompt() {
            opts.onToolEvent?.({
              type: "start",
              id: "bash-1",
              name: "bash",
              args: { command: "npm test" },
            });
            opts.onToolEvent?.({
              type: "start",
              id: "read-a",
              name: "read",
              args: { path: "src/a.ts" },
            });
            opts.onToolEvent?.({
              type: "start",
              id: "read-b",
              name: "read",
              args: { path: "src/b.ts" },
            });
            opts.onToolEvent?.({
              type: "end",
              id: "read-b",
              name: "read",
              args: { path: "src/b.ts" },
              result: {
                content: [{ type: "text", text: "file b" }],
                details: undefined,
              },
              isError: false,
            });
            opts.onToolEvent?.({
              type: "end",
              id: "read-a",
              name: "read",
              args: { path: "src/a.ts" },
              result: {
                content: [{ type: "text", text: "file a" }],
                details: undefined,
              },
              isError: false,
            });
            opts.onAssistantMessage?.("streamed output", "delta");
            return "streamed output final";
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
      const ctx = extensionContext(projectDir);

      createRecipesExtension({ createChildAgentRunner })(pi);
      await pi.emitExtensionEvent(
        { type: "session_start", reason: "startup" } as any,
        ctx,
      );

      const updates: AgentToolResult<any>[] = [];
      const result = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-1",
          { name: "explorer", prompt: "inspect auth flow" },
          undefined,
          (update) => updates.push(update),
          ctx,
        );
      const completed = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-2",
          { action: "wait", id: result?.details?.agent?.agent_run_id },
          undefined,
          undefined,
          ctx,
        );

      expect(createChildAgentRunner).toHaveBeenCalledWith(
        expect.objectContaining({
          recipe: expect.objectContaining({ recipeDir }),
          agentName: "explorer",
          workspaceDir: projectDir,
          modelRegistry: ctx.modelRegistry,
        }),
      );
      expect(updates[0]?.details?.subtasks?.[0]).toEqual(
        expect.objectContaining({
          task: "inspect auth flow",
        }),
      );
      expect(
        updates.some((update) =>
          update.details?.subtasks?.[0]?.nestedTools?.some(
            (tool: { toolName: string }) => tool.toolName === "read",
          ),
        ),
      ).toBe(true);
      // A bash call's displayed command is not a second tool.
      expect(JSON.stringify(updates)).not.toContain('"toolName":"npm test"');
      expect(completed?.content[0]).toEqual(
        expect.objectContaining({
          text: expect.stringContaining("streamed output final"),
        }),
      );
      expect(completed?.details?.agent).toEqual(
        expect.objectContaining({
          prompt: "inspect auth flow",
          status: "completed",
          nested_tools: [
            expect.objectContaining({ toolName: "bash" }),
            expect.objectContaining({
              toolName: "read",
              detail: "file a",
            }),
            expect.objectContaining({
              toolName: "read",
              detail: "file b",
            }),
          ],
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a child's final answer, not the text it streamed across its turns", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-final-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const createChildAgentRunner = vi.fn((opts: any = {}) => ({
        async start() {},
        async prompt() {
          // A delegating child takes a turn, then another for its own results.
          opts.onAssistantMessage?.(
            "Started two explorers to look into it. ",
            "delta",
          );
          opts.onAssistantMessage?.("Done.", "delta");
          return "Done.";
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
      const completed = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-2",
          { action: "wait", id: started?.details?.agent?.agent_run_id },
          undefined,
          undefined,
          ctx,
        );

      expect(completed?.details?.agent?.status).toBe("completed");
      expect(completed?.details?.agent?.output).toBe("Done.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("reports no final response when a child's last turn has no text, not its earlier turns", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-silent-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const createChildAgentRunner = vi.fn((opts: any = {}) => ({
        async start() {},
        async prompt() {
          // A delegating child takes a turn, then another for its own results.
          opts.onAssistantMessage?.(
            "Started two explorers to look into it. ",
            "delta",
          );
          return "";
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
      const completed = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-2",
          { action: "wait", id: started?.details?.agent?.agent_run_id },
          undefined,
          undefined,
          ctx,
        );

      expect(completed?.details?.agent?.status).toBe("completed");
      expect(completed?.details?.agent?.output).toBe("(no final response)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("appends scoped child events to Pi's canonical session stream", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-events-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const childEvent = {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "child answer" }],
          usage: { input: 3, output: 2, cacheRead: 1, cost: { total: 0.02 } },
        },
      };
      const droppedChildEvent = { type: "agent_start" };
      const createChildAgentRunner = vi.fn((opts: any = {}) => ({
        async start() {},
        async prompt() {
          opts.onEvent?.(droppedChildEvent);
          opts.onEvent?.(childEvent);
          opts.onAssistantMessage?.("child answer", "final");
          return "child answer";
        },
        async steer() {},
        async followUp() {},
        async cancel() {},
        async shutdown() {},
      }));
      const onAgentRunEvent = vi.fn(async (_event: unknown) => {
        throw new Error("observer rejected");
      });
      const pi = createMockExtensionAPI();
      const appendEntry = pi.appendEntry.bind(pi);
      let failedOnce = false;
      const appendEntrySpy = vi
        .spyOn(pi, "appendEntry")
        .mockImplementation((type: string, data?: unknown) => {
          if (type === "agent_run_event" && !failedOnce) {
            failedOnce = true;
            throw new Error("session persistence failed");
          }
          return appendEntry(type, data);
        });
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      const ctx = { ...extensionContext(projectDir), mode: "json" } as any;

      createRecipesExtension({ createChildAgentRunner, onAgentRunEvent })(pi);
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
      const completed = await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-2",
          { action: "wait", id: started?.details?.agent?.agent_run_id },
          undefined,
          undefined,
          ctx,
        );

      expect(completed?.details?.agent?.status).toBe("completed");
      const envelope = expect.objectContaining({
        type: "agent_run_event",
        agent_run_id: started?.details?.agent?.agent_run_id,
        parent_agent_run_id: "root",
        agent_name: "explorer",
        invocation_name: "explorer",
        depth: 1,
        event: childEvent,
      });
      expect(onAgentRunEvent).toHaveBeenCalledWith(envelope);
      expect(
        appendEntrySpy.mock.calls.filter(
          ([type]) => type === "agent_run_event",
        ),
      ).toHaveLength(2);
      expect(
        pi.entries.filter(
          (entry: { customType: string }) =>
            entry.customType === "agent_run_event",
        ),
      ).toEqual([
        {
          customType: "agent_run_event",
          data: onAgentRunEvent.mock.calls[1]?.[0],
        },
      ]);
      // The session records the Recipe and agent it runs, so whoever continues it can start them again.
      expect(pi.entries).toContainEqual({
        customType: "recipe_session",
        data: expect.objectContaining({ recipe_dir: recipeDir, agent: "main" }),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Recipes extension child run events", () => {
  it("passes a child's streaming events to the observer without appending them", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-stream-events-"));
    try {
      const recipeDir = writeRecipe(root);
      const projectDir = join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const partial = (text: string) => ({
        content: [{ type: "text", text }],
        details: {},
      });
      const childEvents = [
        { type: "tool_execution_start", toolCallId: "c1", toolName: "bash" },
        {
          type: "tool_execution_update",
          toolCallId: "c1",
          toolName: "bash",
          partialResult: partial("line 1\n"),
        },
        {
          type: "tool_execution_update",
          toolCallId: "c1",
          toolName: "bash",
          partialResult: partial("line 1\nline 2\n"),
        },
        {
          type: "tool_execution_end",
          toolCallId: "c1",
          toolName: "bash",
          result: partial("line 1\nline 2\n"),
          isError: false,
        },
        { type: "message_start", message: { role: "assistant", content: [] } },
        {
          type: "message_update",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "do" }],
          },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
          },
        },
      ];
      const createChildAgentRunner = vi.fn((opts: any = {}) => ({
        async start() {},
        async prompt() {
          for (const event of childEvents) opts.onEvent?.(event);
          opts.onAssistantMessage?.("done", "final");
          return "done";
        },
        async steer() {},
        async followUp() {},
        async cancel() {},
        async shutdown() {},
      }));
      const onAgentRunEvent = vi.fn();
      const pi = createMockExtensionAPI();
      pi.flagValues.set("recipe", recipeDir);
      pi.flagValues.set("agent", "main");
      const ctx = { ...extensionContext(projectDir), mode: "json" } as any;

      createRecipesExtension({ createChildAgentRunner, onAgentRunEvent })(pi);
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
      await pi.tools
        .get("agent")
        ?.execute(
          "tool-call-2",
          { action: "wait", id: started?.details?.agent?.agent_run_id },
          undefined,
          undefined,
          ctx,
        );

      const observed = onAgentRunEvent.mock.calls.map(
        ([envelope]) => envelope.event,
      );
      expect(observed).toEqual(childEvents);
      const appended = pi.entries
        .filter(
          (entry: { customType: string }) =>
            entry.customType === "agent_run_event",
        )
        .map((entry) => (entry.data as { event: unknown }).event);
      expect(appended).toEqual(
        childEvents.filter(
          (event) =>
            event.type !== "tool_execution_update" &&
            event.type !== "message_update",
        ),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
