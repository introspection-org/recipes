/**
 * The agent, shared by every host: its tools, its model, and how a harness is
 * opened over whatever storage the host provides.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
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
import type { ModelChoice } from "./models";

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

export interface AgentEnv {
  /** Milliseconds the tool waits before its MCP call, so a run can be interrupted mid-call. */
  TOOL_DELAY_MS?: string;
}

export interface AgentHost extends Pick<HarnessOptions, "onWake"> {
  /** The model: the host's gateway (`./models`), or the fake one (`../fake/model`) in tests. */
  model: ModelChoice;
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
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  const { provider, modelId, credential } = host.model;
  if (credential) await credentials.modify(provider.id, async () => credential);
  models.setProvider(provider);
  const model = { provider: provider.id, modelId };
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
