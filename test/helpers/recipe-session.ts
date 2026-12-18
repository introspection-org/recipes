import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai/compat";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { resolveRecipe } from "../../src/recipe/resolve.js";
import {
  createAgentSession,
  type RecipeSessionHandle,
} from "../../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../../src/test-utils.js";

export type Part = AssistantMessage["content"][number];

/** An Anthropic reply of `content`, reporting `input` tokens sent. */
export function message(content: Part[], input = 0): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    usage: {
      input,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((part) => part.type === "toolCall")
      ? "toolUse"
      : "stop",
    timestamp: Date.now(),
  };
}

export const text = (body: string): AssistantMessage =>
  message([{ type: "text", text: body } as Part]);

export const call = (
  id: string,
  name: string,
  args: Record<string, unknown>,
): Part => ({ type: "toolCall", id, name, arguments: args }) as Part;

/** One reply per command, each a single bash call `t1`, `t2`, … */
export const bashCalls = (...commands: string[]): AssistantMessage[] =>
  commands.map((command, i) =>
    message([call(`t${i + 1}`, "bash", { command })]),
  );

/** What the model sees of a request: each message's role and content, not Pi's `details`. */
export const sent = (messages: readonly unknown[]): string =>
  JSON.stringify(
    (messages as { role: string; content?: unknown }[]).map(
      ({ role, content }) => ({ role, content }),
    ),
  );

type Context = Parameters<
  RecipeSessionHandle["session"]["agent"]["streamFunction"]
>[1];

/**
 * Answers request n with `reply(n, context)`, or "done" when it gives
 * nothing, after `record` sees the request.
 */
export function answer(
  handle: RecipeSessionHandle,
  reply: (n: number, context: Context) => AssistantMessage | undefined,
  record: (context: Context) => void = () => {},
): void {
  let n = 0;
  handle.session.agent.streamFunction = (_model, context) => {
    record(context);
    const next = reply(n++, context) ?? text("done");
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...next, content: [] } });
      stream.push({
        type: "done",
        reason: next.stopReason === "toolUse" ? "toolUse" : "stop",
        message: next,
      });
    });
    return stream;
  };
}

/** Answers request n with replies[n], recording what each request sends. */
export function script(
  handle: RecipeSessionHandle,
  replies: AssistantMessage[],
  requests: string[],
  systems: string[] = [],
  conversation: string[] = [],
): void {
  answer(
    handle,
    (n) => replies[n],
    (context) => {
      requests.push(sent(context.messages));
      const roles = context.messages as { role: string }[];
      systems.push(JSON.stringify(roles.filter((m) => m.role === "system")));
      conversation.push(
        JSON.stringify(roles.filter((m) => m.role !== "system")),
      );
    },
  );
}

/** The fixture agent's YAML: Haiku, `tools`, then `rest`. */
export const agentYaml = (tools: string, rest: string[]): string =>
  [
    "name: agent",
    "ai:",
    "  model: anthropic/claude-haiku-5-5",
    `tools: ${tools}`,
    ...rest,
  ].join("\n");

/** The fixture agent with `session.context` set to `context`'s lines, or none. */
export const contextAgent = (tools: string, context: string[] | null): string =>
  agentYaml(
    tools,
    context
      ? ["session:", "  context:", ...context.map((line) => `    ${line}`)]
      : [],
  );

const testKey = async () => ({ type: "api_key" as const, key: "test-key" });

/** Embedded sessions on fixture Recipes, each disposed and removed by `dispose`. */
export function recipeSessions() {
  const cleanups: Array<() => void> = [];
  const handles: RecipeSessionHandle[] = [];
  return {
    /** A fixture Recipe whose agent is `agent`. */
    fixture(agent: string) {
      const created = writeFixtureRecipe();
      cleanups.push(created.cleanup);
      writeFileSync(join(created.recipeDir, "agents", "agent.yaml"), agent);
      return created;
    },
    /** Resolves a fixture Recipe whose agent is `agent`, when called. */
    resolves(agent: string) {
      const { recipeDir } = this.fixture(agent);
      return () => resolveRecipe({ recipeDir });
    },
    async open(
      created: { recipeDir: string; workspaceDir: string },
      sessionManager?: SessionManager,
    ): Promise<RecipeSessionHandle> {
      const credentials = new InMemoryCredentialStore();
      await credentials.modify("anthropic", testKey);
      const handle = await createAgentSession({
        recipe: resolveRecipe({ recipeDir: created.recipeDir }),
        cwd: created.workspaceDir,
        credentials,
        env: cleanEnv(),
        runController: null,
        ...(sessionManager ? { sessionManager } : {}),
      });
      handles.push(handle);
      return handle;
    },
    /** Something else to undo at `dispose`. */
    cleanup(undo: () => void) {
      cleanups.push(undo);
    },
    async dispose() {
      for (const handle of handles.splice(0)) await handle.dispose();
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}
