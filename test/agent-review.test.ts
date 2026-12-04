/** The `agent` tool's `review` action: the built-in reviewer, with its caller's read tools, on a model the caller picks. */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentTool,
  type AgentRunEvent,
  type AgentRunSummary,
} from "../src/agents.js";
import {
  DEFAULT_REVIEW_MODEL,
  REVIEW_SKILL,
} from "../src/agent-tool/reviewer.js";
import { AgentMessageBus } from "../src/child/messages.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import {
  createAgentSessionInternal,
  type CreateAgentSessionInternalOptions,
  type RecipeSessionHandle,
} from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";
import { agentPiSession } from "./helpers/agent-session.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const text = (result: any): string => result?.content?.[0]?.text ?? "";

/** A session that answers `reply` to every prompt. */
function answering(reply = '{"verdict":"pass"}'): RecipeSessionHandle {
  return {
    session: {
      messages: [{ role: "assistant", content: reply }],
      prompt: vi.fn(async () => {}),
      steer: vi.fn(async () => {}),
      followUp: vi.fn(async () => {}),
      pendingMessageCount: 0,
      clearQueue: () => ({ steering: [], followUp: [] }),
      abort: vi.fn(async () => {}),
    },
    dispose: vi.fn(async () => {}),
  } as unknown as RecipeSessionHandle;
}

async function credentials(): Promise<InMemoryCredentialStore> {
  const store = new InMemoryCredentialStore();
  for (const provider of ["openai", "anthropic"])
    await store.modify(provider, async () => ({
      type: "api_key",
      key: "test-key",
    }));
  return store;
}

/**
 * An `agent` tool over an in-process controller on a Recipe whose only
 * subagent is `helper`: no agent file declares a reviewer. `factory` creates
 * each child's session; by default it records the options and answers.
 */
function inProcess(
  factory?: (
    options: CreateAgentSessionInternalOptions,
  ) => Promise<RecipeSessionHandle>,
  extra: {
    credentials?: InMemoryCredentialStore;
    fixture?: Parameters<typeof writeFixtureRecipe>[0];
  } = {},
  /** The calling agent's tools; `null` creates the tool without them, as a host that passes none does. */
  callerTools: readonly string[] | null = ["read"],
) {
  const { fixture, ...options } = extra;
  const { recipeDir, workspaceDir, cleanup } = writeFixtureRecipe({
    subagents: ["helper"],
    ...fixture,
  });
  cleanups.push(cleanup);
  writeChannelPackage(recipeDir);
  const recipe = resolveRecipe({ recipeDir });
  const sessions: CreateAgentSessionInternalOptions[] = [];
  const events: AgentRunEvent[] = [];
  const controller = createInProcessRunController({
    recipe,
    cwd: workspaceDir,
    env: cleanEnv(),
    messages: new AgentMessageBus(),
    ...options,
    onAgentRunEvent: (event) => {
      events.push(event);
    },
    sessionFactory: async (options) => {
      sessions.push(options);
      // A child session reports its events through `onEvent`.
      options.onEvent?.({
        type: "tool_execution_start",
        toolCallId: "1",
        toolName: "bash",
        args: { command: "git diff" },
      } as never);
      return factory ? factory(options) : answering();
    },
  });
  const tool = createAgentTool(
    controller,
    recipe.agents.get("agent")!.subagents,
    callerTools === null ? {} : { callerTools: () => callerTools },
  );
  const agent = (params: Record<string, unknown>) =>
    tool.execute("call", params as never, undefined, undefined, {} as never);
  return { recipe, controller, sessions, events, agent, workspaceDir };
}

const CHANNEL = "@introspection-ai/recipe-channel-custom";

/**
 * A channel package that refuses, as the channels connector does, to load
 * requiring a reply for an agent without the channels tool.
 */
function writeChannelPackage(recipeDir: string): void {
  const dir = join(recipeDir, "node_modules", ...CHANNEL.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: CHANNEL, version: "0.1.0", type: "module" }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `export default { provider: "custom", tools: [{ id: "reply", name: "custom_reply", defaultActive: false }],
      createExtension(options) {
        if (options.requireReply && !options.tools.includes("custom_reply"))
          throw new Error("requireReply needs the channels tool with the reply command enabled");
        return () => {};
      } };\n`,
  );
}

/** A host's own implementation of the tool `name`, in place of Pi's. */
function hostTool(name: string) {
  return defineTool({
    name,
    label: name,
    description: `The host's own ${name}`,
    parameters: { type: "object", properties: {} } as never,
    execute: async () => ({ content: [], details: undefined }),
  });
}

/** The agent a child session was created for. */
const selected = (options: CreateAgentSessionInternalOptions) =>
  options.recipe!.selectAgent(options.agentName);

describe("agent review", () => {
  it("runs the reviewer on the default model at medium thinking, needing no agent file", async () => {
    const { recipe, sessions, agent } = inProcess();
    expect([...recipe.agents.keys()]).not.toContain("reviewer");
    const result = await agent({
      action: "review",
      prompt: "review abc..def",
      wait: true,
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toMatch(/^run agent-run-\w+ \(reviewer: /);
    expect(text(result)).toContain('{"verdict":"pass"}');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.agentName).toBe("reviewer");
    const reviewer = selected(sessions[0]!);
    expect(reviewer.modelSpec).toBe(DEFAULT_REVIEW_MODEL);
    expect(reviewer.thinkingLevel).toBe("medium");
    expect(reviewer.modelConfig).toBeUndefined();
    // The Recipe's agents are unchanged, and the tool never lists the reviewer.
    expect([...recipe.agents.keys()]).not.toContain("reviewer");
    expect(
      (await agent({ action: "start", name: "reviewer", prompt: "go" }))
        .isError,
    ).toBe(true);
  });

  it("runs the reviewer on the model and thinking level the call names", async () => {
    const { sessions, agent } = inProcess();
    await agent({
      action: "review",
      prompt: "review",
      model: "anthropic/claude-sonnet-4-5",
      thinking_level: "high",
      wait: true,
    });
    const reviewer = selected(sessions[0]!);
    expect(reviewer.modelSpec).toBe("anthropic/claude-sonnet-4-5");
    expect(reviewer.thinkingLevel).toBe("high");
  });

  it("requires a prompt", async () => {
    const { sessions, agent } = inProcess();
    const result = await agent({ action: "review" });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("A review requires prompt.");
    expect(sessions).toEqual([]);
  });

  it("fails a run on a model the session can't serve, naming it, and starts no other", async () => {
    const store = await credentials();
    const { sessions, agent } = inProcess(
      (options) => createAgentSessionInternal(options),
      { credentials: store },
    );
    const result = await agent({
      action: "review",
      prompt: "review",
      model: "openai/no-such-model",
      wait: true,
    });
    const run = (result.details as { agent: AgentRunSummary }).agent;
    expect(run.status).toBe("failed");
    expect(run.error).toContain("openai/no-such-model");
    expect(text(result)).toContain("openai/no-such-model");
    expect(sessions.map((options) => selected(options).modelSpec)).toEqual([
      "openai/no-such-model",
    ]);
  });

  it.each([
    {
      caller: ["read", "bash", "grep", "find", "ls", "edit", "write"],
      tools: ["read", "grep", "find", "ls"],
      says: "run no commands",
    },
    { caller: ["read", "edit"], tools: ["read"], says: "run no commands" },
    { caller: [], tools: [], says: "review the brief alone" },
    { caller: null, tools: [], says: "review the brief alone" },
  ])(
    "gives the reviewer its caller's read tools ($caller), never more, no skills, and the review skill in its prompt",
    async ({ caller, tools, says }) => {
      const store = await credentials();
      const seen: {
        tools?: string[];
        skills?: string[];
        prompt?: string;
        model?: string;
        thinking?: string;
      } = {};
      const { agent } = inProcess(
        async (options) => {
          const real = await createAgentSessionInternal(options);
          seen.tools = real.session.getActiveToolNames().sort();
          seen.skills = real.session.resourceLoader
            .getSkills()
            .skills.map((skill) => skill.filePath);
          seen.prompt = real.session.systemPrompt;
          seen.model = `${real.session.model?.provider}/${real.session.model?.id}`;
          seen.thinking = real.session.thinkingLevel;
          await real.dispose();
          return answering();
        },
        { credentials: store },
        caller,
      );
      const result = await agent({
        action: "review",
        prompt: "review",
        wait: true,
      });
      expect(result.isError).toBeFalsy();
      expect(seen.tools).toEqual([...tools, "send_message"].sort());
      expect(seen.skills).toEqual([]);
      expect(seen.prompt).toContain("You are a reviewer.");
      expect(seen.prompt).toContain(says);
      // The review skill is in its prompt, whatever tools it has, and offered as none.
      const doing = readFileSync(REVIEW_SKILL, "utf8").split(
        "## Doing a review",
      )[1]!;
      expect(seen.prompt).toContain('Follow "Doing a review"');
      expect(seen.prompt).toContain(`## Doing a review${doing.trimEnd()}`);
      expect(seen.prompt).not.toContain("<available_skills>");
      // Nothing of the Recipe's own prompt reaches it.
      expect(seen.prompt).not.toContain("conformance fixture");
      expect(seen.model).toBe(DEFAULT_REVIEW_MODEL);
      expect(seen.thinking).toBe("medium");
    },
  );

  it.each([
    // Never bash: the reviewer runs no commands.
    { caller: ["read", "bash", "grep"], tools: ["read", "grep"] },
    { caller: ["read"], tools: ["read"] },
    { caller: [], tools: [] },
    // The host implements read itself, through customTools or an extension, so the reviewer gets none.
    { caller: ["read", "grep"], custom: ["read"], tools: ["grep"] },
    { caller: ["read", "grep"], extension: ["read"], tools: ["grep"] },
  ])(
    "gives the reviewer the calling agent's built-in read tools through the session API ($caller, host's own: $custom, extension's: $extension)",
    async ({ caller, custom = [], extension = [], tools }) => {
      const { recipeDir, workspaceDir, cleanup } = writeFixtureRecipe({
        subagents: ["helper"],
        tools: caller,
      });
      cleanups.push(cleanup);
      const children: CreateAgentSessionInternalOptions[] = [];
      const handle = await createAgentSessionInternal({
        recipe: resolveRecipe({ recipeDir }),
        credentials: await credentials(),
        env: cleanEnv(),
        cwd: workspaceDir,
        sessionRole: "root",
        customTools: custom.map(hostTool),
        extensionFactories: [
          (pi) => {
            for (const name of extension) pi.registerTool(hostTool(name));
          },
        ],
        sessionFactory: async (options) => {
          children.push(options);
          return answering();
        },
      });
      cleanups.push(() => void handle.dispose());
      const tool = handle.session.getToolDefinition("agent")!;
      await tool.execute(
        "call",
        { action: "review", prompt: "review", wait: true } as never,
        undefined,
        undefined,
        {} as never,
      );
      expect(selected(children[0]!).tools).toEqual(tools);
    },
  );

  it("starts a review on a Recipe whose channel requires a reply, loading none of its connectors", async () => {
    const { agent } = inProcess(
      async (options) => {
        // The real session starts; the reply is a stub, so no model is called.
        await (await createAgentSessionInternal(options)).dispose();
        return answering();
      },
      {
        credentials: await credentials(),
        fixture: {
          dependencies: { [CHANNEL]: ">=0.1.0" },
          manifestPi: {
            channels: [{ provider: "custom", requireReply: true }],
          },
        },
      },
    );
    const result = await agent({
      action: "review",
      prompt: "review",
      wait: true,
    });
    const run = (result.details as { agent: AgentRunSummary }).agent;
    expect(run.error).toBeUndefined();
    expect(run.status).toBe("completed");
  });

  it("shows the run in run lines and events as the reviewer, and closes like any run", async () => {
    const { agent, events } = inProcess();
    const started = await agent({
      action: "review",
      prompt: "review",
      label: "second look",
    });
    const id = (started.details as { agent: AgentRunSummary }).agent
      .agent_run_id;
    expect(text(started)).toBe(
      `Started run ${id} (reviewer: second look) [running]`,
    );
    const waited = await agent({ action: "wait", id });
    expect(text(waited)).toContain(`run ${id} (reviewer: second look)`);
    expect(events.map((event) => event.agent_name)).toContain("reviewer");
    expect(events[0]).toMatchObject({ agent_run_id: id, depth: 1 });
    const status = await agent({ action: "status" });
    expect(text(status)).toContain(`run ${id} (reviewer: second look)`);
    const closed = await agent({ action: "close", id });
    expect(text(closed)).toContain(`Closed run ${id} (reviewer: second look)`);
  });

  it.each([
    // Pi's built-ins here are read, bash, edit and write; never bash.
    { caller: ["read", "bash", "edit"], tools: ["read"] },
    { caller: [], tools: [] },
    // An extension registers its own read, so the reviewer gets none.
    { caller: ["read", "bash"], extension: ["read"], tools: [] },
  ])(
    "works in a Pi session, where the child runner gets the reviewer on its model with the caller's built-in read tools ($caller, extension's: $extension)",
    async ({ caller, extension = [], tools }) => {
      const root = mkdtempSync(join(tmpdir(), "pi-recipe-review-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const session = await agentPiSession(root, root, undefined, caller);
      // As Pi has them once the session is configured, before the agent's turn.
      session.pi.setActiveTools(caller);
      for (const name of extension) session.pi.registerTool(hostTool(name));
      const result = await session.agent({
        action: "review",
        prompt: "review",
        model: "anthropic/claude-sonnet-4-5",
        wait: true,
      });
      expect(text(result)).toMatch(/^run \S+ \(reviewer: /);
      const opts = session.createChildAgentRunner.mock.calls[0]![0] as any;
      expect(opts.agentName).toBe("reviewer");
      const reviewer = opts.recipe.selectAgent(opts.agentName);
      expect(reviewer.modelSpec).toBe("anthropic/claude-sonnet-4-5");
      expect(reviewer.thinkingLevel).toBe("medium");
      expect(reviewer.tools).toEqual(tools);
      expect(reviewer.subagents.size).toBe(0);
      // The Recipe's own agents still select as before.
      expect(opts.recipe.selectAgent("explorer").name).toBe("explorer");
    },
  );
});
