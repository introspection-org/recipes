/**
 * The agent, shared by every host: its tools, its model, and how a harness is
 * opened over whatever storage the host provides.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  InMemoryCredentialStore,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  createDurableAgUiAgent,
  type AgUiAgent,
  type DurableAgUiAgentOptions,
} from "@introspection-ai/recipes/ag-ui";
import { callMcpTool, type McpBinding } from "../mcp/client";

export const context = BACKGROUND_CONTEXT;

/**
 * The agent's one tool: it calls `echo` on the MCP server. `delayMs` makes a
 * call slow enough to interrupt, to watch a run resume.
 */
function echoTool(mcp: McpBinding, delayMs: number) {
  return defineTool({
    name: "echo",
    description: "Echo a message through the hello MCP server",
    parameters: obj({ message: str() }),
    // The call changes nothing on the server, so one cut off by a restart may run again.
    replay: "safe",
    execute: async (args, api) => {
      api.output(`Calling the hello MCP server at ${mcp.url}...\n`);
      if (delayMs > 0)
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      const text = await callMcpTool(mcp, "echo", { message: args.message });
      return { output: [{ type: "text", text }] };
    },
  });
}

/**
 * A scripted model, so the example runs with no credential. It reads the
 * conversation, as a model does: a tool result gets the answer, anything else
 * a call to `echo` with the user's message. That keeps a run resumed in a new
 * process on the same path.
 */
function scriptedModel() {
  const faux = fauxProvider({ tokensPerSecond: 40 });
  const textOf = (content: unknown): string =>
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => (part?.type === "text" ? String(part.text) : ""))
            .join("")
        : "";
  const reply: FauxResponseStep = (conversation) => {
    const last = conversation.messages.at(-1);
    return last?.role === "toolResult"
      ? fauxAssistantMessage(
          `The hello MCP server answered: ${textOf(last.content)}`,
        )
      : fauxAssistantMessage(
          [
            fauxText("Let me ask the hello MCP server."),
            fauxToolCall("echo", { message: textOf(last?.content) }),
          ],
          { stopReason: "toolUse" },
        );
  };
  // The provider takes a finite script: one step per model call.
  faux.setResponses(Array.from({ length: 1000 }, () => reply));
  return { provider: faux.provider, model: faux.getModel() };
}

export interface AgentEnv {
  /** Set to run a real model; unset, the scripted one answers. */
  ANTHROPIC_API_KEY?: string;
  AGENT_MODEL?: string;
  /** Milliseconds the tool waits before its MCP call, so a run can be interrupted mid-call. */
  TOOL_DELAY_MS?: string;
}

export interface AgentHost extends Pick<HarnessOptions, "onWake"> {
  /** Where the agent's MCP server is. */
  mcp: McpBinding;
}

type Storage = Parameters<typeof Harness.open>[0];

/** Open the agent's harness over `storage`: the one call each host makes its own way. */
export async function openHarness(
  storage: Storage,
  env: AgentEnv,
  host: AgentHost,
): Promise<Harness> {
  // The key comes from the host's own env, which is not `process.env` on every host.
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  let model: { provider: string; modelId: string };
  if (env.ANTHROPIC_API_KEY) {
    const key = env.ANTHROPIC_API_KEY;
    await credentials.modify("anthropic", async () => ({
      type: "api_key",
      key,
    }));
    models.setProvider(anthropicProvider());
    model = {
      provider: "anthropic",
      modelId: env.AGENT_MODEL ?? "claude-sonnet-5-5",
    };
  } else {
    const scripted = scriptedModel();
    models.setProvider(scripted.provider);
    model = { provider: scripted.model.provider, modelId: scripted.model.id };
  }
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "demo",
      tools: [echoTool(host.mcp, Number(env.TOOL_DELAY_MS ?? 0) || 0)],
    }),
  );
  const harness = await Harness.open(
    storage,
    { models, registry, onWake: host.onWake },
    context,
  );
  // `root()` records the agent's choices on first use and returns the same conversation after.
  await harness.root(context, { agent: { model } });
  return harness;
}

/** Serve an open harness's conversation as an AG-UI agent. */
export async function agentOn(
  harness: Harness,
  options: Pick<DurableAgUiAgentOptions, "beforeSubmit" | "onDisconnect"> = {},
): Promise<AgUiAgent> {
  return createDurableAgUiAgent(await harness.root(context), {
    context,
    ...options,
  });
}
