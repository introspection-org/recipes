import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  CredentialStore,
} from "@earendil-works/pi-ai";
import { getEnvApiKey } from "@earendil-works/pi-ai/compat";
import type {
  ModelRegistry,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";

import type { McpDiscoveryRequirement } from "../mcp/tools.js";
import type { RecipeAgentDecisionConfig } from "../recipe/model.js";
import type { RecipePackageBrowser } from "../recipe/package.js";
import type { ResolvedRecipeAgent } from "../recipe/resolve.js";

/** The slice of Pi's model registry, or its model runtime, that decisions use. */
export type DecisionRegistry = Pick<
  ModelRegistry,
  "getModelsOfType" | "getAvailableOfType" | "classify"
>;

type DecisionAgent = Pick<
  ResolvedRecipeAgent,
  "manifest" | "tools" | "modelConfig"
>;

/** What browser-agent's `DecisionDriver` asks, and gets back. */
interface DecisionRequest {
  state: Record<string, unknown>;
  questions: Record<
    string,
    { type: "choice"; instructions: unknown; criteria: Record<string, unknown> }
  >;
}

/** One entry of browser-agent's `DecisionDriver`. */
export interface DecisionModel {
  provider: string;
  model: string;
  url?: string;
  ask(request: DecisionRequest): Promise<{
    answers?: Record<string, unknown>;
    usage?: Record<string, unknown>;
  }>;
}

/** Whether the agent gets the browser's `run`: it names a decision model and the Recipe allows the command. */
export function offersBrowserRun(
  browser: RecipePackageBrowser | undefined,
  agentTools: readonly string[],
  decision: RecipeAgentDecisionConfig | undefined,
): decision is RecipeAgentDecisionConfig {
  return (
    decision !== undefined &&
    browser !== undefined &&
    agentTools.includes("browser") &&
    (browser.commands?.includes("run") ?? true)
  );
}

const decisionSpecs = (decision: RecipeAgentDecisionConfig) => [
  decision.model,
  ...(decision.fallbacks ?? []),
];

export const noDecisionModel = (decision: RecipeAgentDecisionConfig) =>
  `No model in ai.decision is connected: add an API key for ${decisionSpecs(decision).join(" or ")}`;

/**
 * The models of `ai.decision` this host has a credential for, in order; none
 * when it has no key. A chat model cannot stand in for a decision model, so one
 * Pi does not list as a classifier fails.
 */
export async function connectedDecisionModels(
  registry: DecisionRegistry,
  decision: RecipeAgentDecisionConfig,
): Promise<ClassifierModel<ClassifierApi>[]> {
  const usable: ClassifierModel<ClassifierApi>[] = [];
  for (const spec of decisionSpecs(decision)) {
    const slash = spec.indexOf("/");
    const provider = spec.slice(0, slash);
    const id = spec.slice(slash + 1);
    const named = (model: ClassifierModel<ClassifierApi>) => model.id === id;
    if (!registry.getModelsOfType("classifier", provider).some(named))
      throw new Error(
        `ai.decision names ${spec}, which is not a decision model Pi knows; a chat model cannot be used here`,
      );
    const available = await registry.getAvailableOfType("classifier", provider);
    const model = available.find(named);
    if (model) usable.push(model);
  }
  return usable;
}

/** `connectedDecisionModels`, failing when there is none to call. */
export async function resolveDecisionModels(
  registry: DecisionRegistry,
  decision: RecipeAgentDecisionConfig,
): Promise<ClassifierModel<ClassifierApi>[]> {
  const usable = await connectedDecisionModels(registry, decision);
  if (usable.length === 0) throw new Error(noDecisionModel(decision));
  return usable;
}

/**
 * Fails an agent's start when `ai.decision` names something that is not a
 * decision model. A missing key only takes `run` away (`registerBrowserTool`).
 */
export async function assertBrowserDecision(
  registry: DecisionRegistry,
  agent: DecisionAgent,
  mcpDiscovery?: McpDiscoveryRequirement,
): Promise<void> {
  // An image build's session runs no turn and may hold no key.
  if (mcpDiscovery === "defer") return;
  const decision = agent.modelConfig?.decision;
  if (offersBrowserRun(agent.manifest.browser, agent.tools, decision))
    await connectedDecisionModels(registry, decision);
}

/**
 * Gives a session the keys its environment holds for its browser's decision
 * models. The host's own credentials come first, and its store is not changed.
 */
export async function connectBrowserDecision(
  runtime: Pick<ModelRuntime, "setRuntimeApiKey">,
  agent: DecisionAgent,
  env: NodeJS.ProcessEnv,
  credentials: CredentialStore,
): Promise<void> {
  const decision = agent.modelConfig?.decision;
  if (!offersBrowserRun(agent.manifest.browser, agent.tools, decision)) return;
  const providers = decisionSpecs(decision).map((spec) =>
    spec.slice(0, spec.indexOf("/")),
  );
  for (const provider of new Set(providers)) {
    const key = getEnvApiKey(provider, env as Record<string, string>);
    if (key && !(await credentials.read(provider)))
      await runtime.setRuntimeApiKey(provider, key);
  }
}

const text = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value);

/** TypeSafe's protocol takes JSON in a question; Pi types it, and other protocols take it, as text. */
function questionsFor(
  model: ClassifierModel<ClassifierApi>,
  questions: DecisionRequest["questions"],
): ClassifierContext["questions"] {
  if (model.api === "typesafe-system-one")
    return questions as ClassifierContext["questions"];
  return Object.fromEntries(
    Object.entries(questions).map(([id, question]) => [
      id,
      {
        type: "choice" as const,
        instructions: text(question.instructions),
        criteria: Object.fromEntries(
          Object.entries(question.criteria).map(([key, value]) => [
            key,
            text(value),
          ]),
        ),
      },
    ]),
  );
}

/** `models` as browser-agent asks them, through Pi. */
export function decisionModels(
  registry: DecisionRegistry,
  models: readonly ClassifierModel<ClassifierApi>[],
  signal?: AbortSignal,
): DecisionModel[] {
  return models.map((model) => ({
    provider: model.provider,
    model: model.id,
    url: model.baseUrl,
    async ask(request) {
      const result = await registry.classify(
        model,
        {
          state: request.state as ClassifierContext["state"],
          questions: questionsFor(model, request.questions),
        },
        {
          maxRetries: 2,
          ...(signal ? { signal } : {}),
        },
      );
      if (result.stopReason !== "stop")
        throw new Error(result.errorMessage ?? `request ${result.stopReason}`);
      // Pi 1.1, our oldest supported version, has no `responseId`.
      const { usage, responseId }: typeof result & { responseId?: string } =
        result;
      return {
        answers: result.answers,
        usage: {
          responseModel: result.model,
          ...(responseId ? { responseId } : {}),
          ...(usage
            ? {
                inputTokens: usage.input,
                outputTokens: usage.output,
                cacheReadInputTokens: usage.cacheRead,
                cacheCreationInputTokens: usage.cacheWrite,
              }
            : {}),
        },
      };
    },
  }));
}
