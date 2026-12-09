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
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { vercelAIGatewayProvider } from "@earendil-works/pi-ai/providers/vercel-ai-gateway";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type Extension,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  createDurableAgUiAgent,
  type AgUiAgent,
  type DurableAgUiAgentOptions,
} from "@introspection-ai/recipes/ag-ui";
import { callMcpTool, type McpBinding } from "../mcp/client";
import { owner } from "./identity";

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
    execute: async (args, api, context) => {
      api.output(`Calling the hello MCP server at ${mcp.url}...\n`);
      if (delayMs > 0)
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      // Read from the session, not the request: a run resumed with no request still acts for its owner.
      const claimed = await api.snapshot(owner, context);
      const text = await callMcpTool(
        mcp,
        "echo",
        { message: args.message },
        claimed?.subject
          ? { issuer: claimed.issuer, subject: claimed.subject }
          : undefined,
      );
      return { output: [{ type: "text", text }] };
    },
  });
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (part?.type === "text" ? String(part.text) : ""))
          .join("")
      : "";

const ANSWER = /The answer is (-?\d+(?:\.\d+)?)/;

/**
 * Evaluate `what is <expression>` over numbers and `+ - * /`, where `last
 * answer` stands for the conversation's previous answer. Returns undefined for
 * any other message, and a reply saying so when there is no previous answer.
 */
function arithmetic(
  question: string,
  previous: number | undefined,
): string | undefined {
  const asked = /^\s*what\s+is\s+(.+?)\s*\??\s*$/i.exec(question)?.[1];
  if (!asked) return undefined;
  const usesLast = /\blast\s+answer\b/i.test(asked);
  if (usesLast && previous === undefined) {
    return "There is no last answer in this conversation yet.";
  }
  const expression = asked.replace(
    /\b(?:the\s+)?last\s+answer\b/gi,
    ` ${String(previous)} `,
  );
  const tokens = expression.match(/\d+(?:\.\d+)?|[-+*/]|\S/g) ?? [];
  let at = 0;
  const number = (): number => {
    const sign = tokens[at] === "-" ? (at++, -1) : 1;
    const token = tokens[at++];
    if (token === undefined || !/^\d/.test(token)) throw new Error("NaN");
    return sign * Number(token);
  };
  const product = (): number => {
    let value = number();
    while (tokens[at] === "*" || tokens[at] === "/") {
      value = tokens[at++] === "*" ? value * number() : value / number();
    }
    return value;
  };
  try {
    let value = product();
    while (tokens[at] === "+" || tokens[at] === "-") {
      value = tokens[at++] === "+" ? value + product() : value - product();
    }
    if (at !== tokens.length || !Number.isFinite(value)) return undefined;
    return usesLast
      ? `The answer is ${value}. The last answer was ${previous}, read from this session's stored conversation.`
      : `The answer is ${value}.`;
  } catch {
    return undefined;
  }
}

/**
 * A scripted model, so the example runs with no credential. It reads the
 * conversation, as a model does: a tool result gets the answer; `what is 2+2`
 * gets arithmetic, where `last answer` is the previous answer in the
 * conversation, so a later request shows what the session remembered;
 * `run: <command>` a call to `bash`, on a host with a workspace;
 * anything else a call to `echo` with the user's message. That keeps a run
 * resumed in a new process on the same path.
 */
function scriptedModel() {
  const faux = fauxProvider({ tokensPerSecond: 40 });
  const reply: FauxResponseStep = (conversation) => {
    const last = conversation.messages.at(-1);
    if (last?.role === "toolResult") {
      return fauxAssistantMessage(
        last.toolName === "bash"
          ? `The command printed: ${textOf(last.content)}`
          : `The hello MCP server answered: ${textOf(last.content)}`,
      );
    }
    const command = /^\s*run:\s*(.+)$/is.exec(textOf(last?.content))?.[1];
    if (command) {
      return fauxAssistantMessage(
        [fauxText("Running it."), fauxToolCall("bash", { command })],
        { stopReason: "toolUse" },
      );
    }
    const previous = conversation.messages
      .filter((message) => message.role === "assistant")
      .map((message) => ANSWER.exec(textOf(message.content))?.[1])
      .findLast((answer) => answer !== undefined);
    const answer = arithmetic(
      textOf(last?.content),
      previous === undefined ? undefined : Number(previous),
    );
    if (answer) return fauxAssistantMessage(answer);
    return fauxAssistantMessage(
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
  /**
   * Vercel AI Gateway: an API key, or on Vercel the deployment's OIDC token,
   * which the host passes here so the deployment holds no provider key.
   */
  AI_GATEWAY_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  /** The model id in the chosen provider's catalog. With no key set, the scripted model answers. */
  AGENT_MODEL?: string;
  /** Milliseconds the tool waits before its MCP call, so a run can be interrupted mid-call. */
  TOOL_DELAY_MS?: string;
}

export interface AgentHost extends Pick<HarnessOptions, "onWake"> {
  /** Where the agent's MCP server is. */
  mcp: McpBinding;
  /** A shell and files for the model: the tools, and the environment they run on. Unset, the agent has neither. */
  workspace?: {
    env: NonNullable<HarnessOptions["env"]>;
    tools: Extension;
  };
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
  // The first key set picks the provider; each gateway names models `<vendor>/<model>`.
  const hosted = [
    {
      key: env.AI_GATEWAY_API_KEY,
      provider: vercelAIGatewayProvider(),
      modelId: "anthropic/claude-sonnet-5.5",
    },
    {
      key: env.OPENROUTER_API_KEY,
      provider: openrouterProvider(),
      modelId: "anthropic/claude-sonnet-5.5",
    },
    {
      key: env.ANTHROPIC_API_KEY,
      provider: anthropicProvider(),
      modelId: "claude-sonnet-5-5",
    },
  ].find((candidate) => candidate.key);
  if (hosted?.key) {
    const key = hosted.key;
    await credentials.modify(hosted.provider.id, async () => ({
      type: "api_key",
      key,
    }));
    models.setProvider(hosted.provider);
    model = {
      provider: hosted.provider.id,
      modelId: env.AGENT_MODEL ?? hosted.modelId,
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
  if (host.workspace) registry.install(host.workspace.tools);
  const harness = await Harness.open(
    storage,
    { models, registry, onWake: host.onWake, env: host.workspace?.env },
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
