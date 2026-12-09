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
import { mcpExtensions, type McpOptions } from "../mcp/tools";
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

/** Open the agent's harness over `storage`: the one call each host makes its own way. */
export async function openHarness(
  storage: Storage,
  host: AgentHost,
): Promise<Harness> {
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  await installModels(models, credentials, host.models);
  const registry = createRegistry();
  for (const extension of await mcpExtensions(host.mcp))
    registry.install(extension);
  if (host.workspace) registry.install(host.workspace.tools);
  const harness = await Harness.open(
    storage,
    { models, registry, onWake: host.onWake, env: host.workspace?.env },
    context,
  );
  // `root()` records the agent's choices on first use and returns the same conversation after.
  // A session records the router, so primary and fallback can change without stranding it.
  await harness.root(context, { agent: { model: ROUTER } });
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
