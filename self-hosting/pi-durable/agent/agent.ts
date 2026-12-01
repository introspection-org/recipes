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
  Type,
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
import type { AgUiAgent } from "@introspection-ai/recipes/ag-ui";
import {
  createDurableAgUiAgent,
  type DurableAgUiAgentOptions,
} from "./durable-agent";

export const context = BACKGROUND_CONTEXT;

const weather = defineTool({
  name: "weather",
  description: "Look up the current weather for a city",
  parameters: Type.Object({ city: Type.String() }),
  // A lookup has no side effect, so a call cut off by a restart may run again.
  replay: "safe",
  execute: async (args, api) => {
    api.output(`Looking up ${args.city}...\n`);
    return { output: [{ type: "text", text: `Sunny, 21°C in ${args.city}` }] };
  },
});

const Demo = defineExtension({ name: "demo", tools: [weather] });

/** A scripted model, so the example runs with no credential. */
function scriptedModel() {
  const faux = fauxProvider({ tokensPerSecond: 40 });
  const ask = () =>
    fauxAssistantMessage(
      [
        fauxText("Let me check the weather."),
        fauxToolCall("weather", { city: "Paris" }),
      ],
      { stopReason: "toolUse" },
    );
  const answer = () =>
    fauxAssistantMessage("It is sunny and 21°C there, so no umbrella needed.");
  // One tool round per user message, for as long as the process lives.
  faux.setResponses(
    Array.from({ length: 200 }, (_, turn) => (turn % 2 === 0 ? ask : answer)),
  );
  return { provider: faux.provider, model: faux.getModel() };
}

export interface AgentEnv {
  /** Set to run a real model; unset, the scripted one answers. */
  ANTHROPIC_API_KEY?: string;
  AGENT_MODEL?: string;
}

type Storage = Parameters<typeof Harness.open>[0];

/** Open the agent's harness over `storage`: the one call each host makes its own way. */
export async function openHarness(
  storage: Storage,
  env: AgentEnv = {},
  host: Pick<HarnessOptions, "onWake"> = {},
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
  registry.install(Demo);
  const harness = await Harness.open(
    storage,
    { models, registry, ...host },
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
