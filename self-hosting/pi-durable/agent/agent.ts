/**
 * The agent, shared by every host: its models, its MCP tools, and how a
 * harness is opened over whatever storage the host provides.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  Harness,
  type Extension,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import {
  createDurableAgUiAgent,
  type AgUiAgent,
  type DurableAgUiAgentOptions,
} from "@introspection-ai/recipes/ag-ui";
import { McpTools, type McpOptions } from "../mcp/tools";
import { claimSession, sessionOwner, type Principal } from "./identity";
import { installModels, ROUTER, type ModelConfig } from "./models";

export const context = BACKGROUND_CONTEXT;

export interface AgentHost extends Pick<HarnessOptions, "onWake"> {
  /** The providers, and the primary and fallback models the router picks between. */
  models: ModelConfig;
  /** The MCP servers, by name, and whether the model calls their tools directly or from code mode. */
  mcp: McpOptions;
  /** A shell and files for the model: the tools, and the environment they run on. Unset, the agent has neither. */
  workspace?: {
    env: NonNullable<HarnessOptions["env"]>;
    tools: Extension;
  };
}

type Storage = Parameters<typeof Harness.open>[0];

const mcpTools = new WeakMap<Harness, McpTools>();

/** Open the agent's harness over `storage`: the one call each host makes its own way. */
export async function openHarness(
  storage: Storage,
  host: AgentHost,
): Promise<Harness> {
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  await installModels(models, credentials, host.models);
  const registry = createRegistry();
  const tools = new McpTools(host.mcp, registry);
  if (host.workspace) registry.install(host.workspace.tools);
  const harness = await Harness.open(
    storage,
    { models, registry, onWake: host.onWake, env: host.workspace?.env },
    context,
  );
  // Listed before a run resumes, so a call it left unfinished finds its tool.
  await tools.list(await sessionOwner(harness));
  mcpTools.set(harness, tools);
  // `root()` records the agent's choices on first use and returns the same conversation after.
  // A session records the router, so primary and fallback can change without stranding it.
  await harness.root(context, {
    agent: { model: ROUTER, modelTools: { remove: tools.legacy } },
  });
  return harness;
}

/**
 * Admit a request to the session: claim it for `principal`, refused when
 * another user owns it, then list the MCP servers for the session's owner.
 * Every host calls this before serving a request.
 */
export async function admit(
  harness: Harness,
  principal: Principal | undefined,
): Promise<void> {
  if (principal) await claimSession(harness, principal);
  await mcpTools.get(harness)!.list(principal ?? (await sessionOwner(harness)));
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
