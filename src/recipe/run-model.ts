/**
 * The model one run of an agent starts on, chosen per call: the agent's
 * `ai.model` or one of its `ai.allowed_models`, and the thinking level.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { THINKING_LEVELS, type RecipeAgentModelConfig } from "./model.js";
import type { ResolvedRecipe, ResolvedRecipeAgent } from "./resolve.js";

/** What a caller asks one run of an agent to run on; each field omitted keeps the agent's own. */
export interface RecipeRunModel {
  /** `<provider>/<model_id>`: the agent's `ai.model` or one of its `ai.allowed_models`. */
  model?: string;
  /** Overrides the agent's `ai.thinking_level` for this run. */
  thinkingLevel?: ThinkingLevel;
}

/** A run asked for a model its agent does not allow, or for no thinking level Pi knows. */
export class RecipeRunModelError extends Error {
  override readonly name = "RecipeRunModelError";
}

/** The models an agent may be started on: its `ai.model` first, then its `ai.allowed_models`. */
export function allowedRunModels(
  config: RecipeAgentModelConfig | undefined,
): string[] {
  return [
    ...new Set(
      [config?.name, ...(config?.allowedModels ?? [])].filter(
        (spec): spec is string => Boolean(spec),
      ),
    ),
  ];
}

/**
 * Check a run's model and thinking level against its agent, returning them
 * trimmed, with a model equal to the agent's own `ai.model` dropped. A model
 * the agent does not allow throws {@link RecipeRunModelError} naming the
 * models it does.
 */
export function checkRunModel(
  agentName: string,
  config: RecipeAgentModelConfig | undefined,
  request: RecipeRunModel | undefined,
): RecipeRunModel {
  const level = request?.thinkingLevel;
  if (
    level !== undefined &&
    !(THINKING_LEVELS as readonly string[]).includes(level)
  ) {
    throw new RecipeRunModelError(
      `Unknown thinking_level "${String(level)}": use ${THINKING_LEVELS.join(", ")}`,
    );
  }
  const model = request?.model?.trim();
  const allowed = allowedRunModels(config);
  if (model !== undefined && !allowed.includes(model)) {
    throw new RecipeRunModelError(
      allowed.length > 1
        ? `Agent "${agentName}" cannot run on ${model || '""'}: it allows ${allowed.join(", ")}`
        : `Agent "${agentName}" cannot run on ${model || '""'}: it runs only on ${allowed[0] ?? "its ai.model"}, and lists no ai.allowed_models`,
    );
  }
  return {
    ...(model !== undefined && model !== config?.name ? { model } : {}),
    ...(level !== undefined ? { thinkingLevel: level } : {}),
  };
}

/**
 * Whether a controller started a run on what was asked: its summary records
 * the `model` and `thinking_level` it runs on. A host's controller that does
 * not know them leaves them out, and its run is on the agent's own model.
 */
export function startedOnRunModel(
  run: { model?: string; thinking_level?: string },
  asked: RecipeRunModel,
): boolean {
  return (
    (asked.model === undefined || run.model === asked.model) &&
    (asked.thinkingLevel === undefined ||
      run.thinking_level === asked.thinkingLevel)
  );
}

/** Whether a checked request asks for anything other than the agent's own model and thinking level. */
export function asksForRunModel(run: RecipeRunModel): boolean {
  return run.model !== undefined || run.thinkingLevel !== undefined;
}

/** Why a call asking for a model or thinking level was refused before a controller without `supportsRunModel` started anything. */
export function runModelUnsupported(): string {
  return "This host's run controller cannot choose a run's model or thinking_level, so nothing was started; start it without them.";
}

/** Why a run that a controller started on its agent's own model, not the one asked, was closed. */
export function notStartedOnRunModel(runId: string): string {
  return `This host started run ${runId} on its agent's own model, not the model or thinking_level asked for, so it was closed; start it without them.`;
}

/**
 * The agent as one run of it runs: on the model and thinking level asked for,
 * once {@link checkRunModel} allows them. Its `ai.fallbacks` and every other
 * `ai` setting stay as they are; without a request it is the agent itself.
 */
export function agentWithRunModel(
  agent: ResolvedRecipeAgent,
  request: RecipeRunModel | undefined,
): ResolvedRecipeAgent {
  const run = checkRunModel(agent.name, agent.modelConfig, request);
  if (run.model === undefined && run.thinkingLevel === undefined) return agent;
  return Object.freeze({
    ...agent,
    ...(run.model !== undefined ? { modelSpec: run.model } : {}),
    ...(run.thinkingLevel !== undefined
      ? { thinkingLevel: run.thinkingLevel }
      : {}),
    modelConfig: {
      ...agent.modelConfig,
      ...(run.model !== undefined ? { name: run.model } : {}),
      ...(run.thinkingLevel !== undefined
        ? { thinkingLevel: run.thinkingLevel }
        : {}),
    },
  });
}

/**
 * The model and thinking level a run starts on, checked against its agent
 * before anything starts. An agent the Recipe lacks is left to fail its run,
 * as an unknown name does without a model.
 */
export function checkedRunModel(
  recipe: ResolvedRecipe,
  input: { name: string } & RecipeRunModel,
): RecipeRunModel {
  if (input.model === undefined && input.thinkingLevel === undefined) return {};
  let config;
  try {
    config = recipe.selectAgent(input.name).modelConfig;
  } catch {
    return {};
  }
  return checkRunModel(input.name, config, input);
}

/** A run's `model` and `thinking_level`, as its summary and events record them. */
export function runModelFields(run: RecipeRunModel): {
  model?: string;
  thinking_level?: ThinkingLevel;
} {
  return {
    ...(run.model !== undefined ? { model: run.model } : {}),
    ...(run.thinkingLevel !== undefined
      ? { thinking_level: run.thinkingLevel }
      : {}),
  };
}
