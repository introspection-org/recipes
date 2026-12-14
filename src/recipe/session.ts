const SESSION_KEYS = new Set([
  "steering_mode",
  "follow_up_mode",
  "tool_execution",
  "retry",
  "cache",
  "compaction",
  "context",
  "images",
]);

const SNAKE_CASE_KEY = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

type RecipeQueueMode = "all" | "one-at-a-time";
type RecipeCacheRetention = "none" | "short" | "long";
type RecipeCacheWarming = "off" | "streaming" | "idle";

type RecipeToolExecutionMode = "parallel" | "sequential";

/** How the harness trims the context itself: `off`, at break-even (`auto`) or above a size (`threshold`). */
export type RecipeContextPrune = "off" | "auto" | "threshold";
/** How the model may edit its own context: not at all, with the `context` tool, or in a transcript file. */
export type RecipeContextEditing = "off" | "tool" | "transcript";

/** `session.context`: what each turn re-sends, kept small by the harness, the model, or both. */
export interface RecipeContextConfig {
  prune: RecipeContextPrune;
  /** `threshold`: prune once the context passes this many tokens. */
  maxTokens?: number;
  /** `threshold`: prune down to this many tokens; half of `maxTokens` when omitted. */
  targetTokens?: number;
  /** A status line after each turn: context size, tokens and cost so far, time elapsed. */
  meter: boolean;
  editing: RecipeContextEditing;
  /** `transcript`: the file's path, relative to the session's working directory. */
  transcriptPath?: string;
}

export interface RecipeAgentSessionConfig {
  steeringMode?: RecipeQueueMode;
  followUpMode?: RecipeQueueMode;
  toolExecution?: RecipeToolExecutionMode;
  settings?: Record<string, unknown>;
  /** `session.compaction.instructions`, for every compaction of the session. */
  compactionInstructions?: string;
  /** `session.cache.retention`, applied as the `cacheRetention` request option. */
  cacheRetention?: RecipeCacheRetention;
  /** `session.context`, applied by the context extension rather than Pi's settings. */
  context?: RecipeContextConfig;
}

export class RecipeSessionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeSessionConfigError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function assertKnownKeys(
  context: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new RecipeSessionConfigError(
      `${context} has unsupported key(s): ${unknown.join(", ")}`,
    );
  }
}

function sessionObject(
  context: string,
  value: unknown,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new RecipeSessionConfigError(`${context}: expected object`);
  }
  for (const key of Object.keys(value)) {
    if (!SNAKE_CASE_KEY.test(key)) {
      throw new RecipeSessionConfigError(`${context} has invalid key "${key}"`);
    }
  }
  return value;
}

function optionalBoolean(
  context: string,
  key: string,
  value: unknown,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new RecipeSessionConfigError(`${context}.${key}: expected boolean`);
  }
  return value;
}

function optionalInteger(
  context: string,
  key: string,
  value: unknown,
  min: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min
  ) {
    throw new RecipeSessionConfigError(
      `${context}.${key}: expected integer >= ${min}`,
    );
  }
  return value;
}

function definedObject(
  entries: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const defined = Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined),
  );
  return Object.keys(defined).length > 0 ? defined : undefined;
}

function parseProviderRetry(
  context: string,
  value: unknown,
): Record<string, unknown> | undefined {
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, [
    "timeout_ms",
    "max_retries",
    "max_retry_delay_ms",
  ]);
  return definedObject({
    timeoutMs: optionalInteger(context, "timeout_ms", data.timeout_ms, 1),
    maxRetries: optionalInteger(context, "max_retries", data.max_retries, 0),
    maxRetryDelayMs: optionalInteger(
      context,
      "max_retry_delay_ms",
      data.max_retry_delay_ms,
      0,
    ),
  });
}

function parseRetry(
  context: string,
  value: unknown,
): Record<string, unknown> | undefined {
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, [
    "enabled",
    "max_retries",
    "base_delay_ms",
    "max_agent_delay_ms",
    "provider",
  ]);
  return definedObject({
    enabled: optionalBoolean(context, "enabled", data.enabled),
    maxRetries: optionalInteger(context, "max_retries", data.max_retries, 0),
    baseDelayMs: optionalInteger(
      context,
      "base_delay_ms",
      data.base_delay_ms,
      0,
    ),
    maxAgentDelayMs: optionalInteger(
      context,
      "max_agent_delay_ms",
      data.max_agent_delay_ms,
      0,
    ),
    provider:
      data.provider === undefined
        ? undefined
        : parseProviderRetry(`${context}.provider`, data.provider),
  });
}

function parseCompaction(
  context: string,
  value: unknown,
): {
  settings?: Record<string, unknown>;
  instructions?: string;
} {
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, [
    "enabled",
    "reserve_tokens",
    "keep_recent_tokens",
    "model_overrides",
    "instructions",
  ]);
  const instructions = data.instructions;
  if (
    instructions !== undefined &&
    (typeof instructions !== "string" || instructions.trim() === "")
  ) {
    throw new RecipeSessionConfigError(
      `${context}.instructions: expected non-empty string`,
    );
  }
  const settings = definedObject({
    enabled: optionalBoolean(context, "enabled", data.enabled),
    reserveTokens: optionalInteger(
      context,
      "reserve_tokens",
      data.reserve_tokens,
      0,
    ),
    keepRecentTokens: optionalInteger(
      context,
      "keep_recent_tokens",
      data.keep_recent_tokens,
      0,
    ),
    modelOverrides:
      data.model_overrides === undefined
        ? undefined
        : parseCompactionModelOverrides(
            `${context}.model_overrides`,
            data.model_overrides,
          ),
  });
  return {
    ...(settings ? { settings } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
  };
}

function parseContext(context: string, value: unknown): RecipeContextConfig {
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, [
    "prune",
    "max_tokens",
    "target_tokens",
    "meter",
    "editing",
    "transcript_path",
  ]);
  const prune = data.prune ?? "off";
  if (prune !== "off" && prune !== "auto" && prune !== "threshold") {
    throw new RecipeSessionConfigError(
      `${context}.prune: expected off, auto or threshold`,
    );
  }
  const editing = data.editing ?? "off";
  if (editing !== "off" && editing !== "tool" && editing !== "transcript") {
    throw new RecipeSessionConfigError(
      `${context}.editing: expected off, tool or transcript`,
    );
  }
  const maxTokens = optionalInteger(context, "max_tokens", data.max_tokens, 1);
  const targetTokens = optionalInteger(
    context,
    "target_tokens",
    data.target_tokens,
    0,
  );
  if (prune === "threshold" && maxTokens === undefined) {
    throw new RecipeSessionConfigError(
      `${context}.max_tokens: required when prune is threshold`,
    );
  }
  if (
    prune !== "threshold" &&
    (maxTokens !== undefined || targetTokens !== undefined)
  ) {
    throw new RecipeSessionConfigError(
      `${context}: max_tokens and target_tokens apply only when prune is threshold`,
    );
  }
  if (
    maxTokens !== undefined &&
    targetTokens !== undefined &&
    targetTokens >= maxTokens
  ) {
    throw new RecipeSessionConfigError(
      `${context}.target_tokens: expected less than max_tokens`,
    );
  }
  const transcriptPath = data.transcript_path;
  if (transcriptPath !== undefined) {
    if (typeof transcriptPath !== "string" || transcriptPath.trim() === "") {
      throw new RecipeSessionConfigError(
        `${context}.transcript_path: expected non-empty string`,
      );
    }
    if (editing !== "transcript") {
      throw new RecipeSessionConfigError(
        `${context}.transcript_path: applies only when editing is transcript`,
      );
    }
  }
  // The transcript replaces the history it covers wholesale, which would drop
  // the harness's own edits; one owner of the history at a time.
  if (editing === "transcript" && prune !== "off") {
    throw new RecipeSessionConfigError(
      `${context}: prune must be off when editing is transcript`,
    );
  }
  return {
    prune,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(targetTokens !== undefined ? { targetTokens } : {}),
    meter: optionalBoolean(context, "meter", data.meter) ?? false,
    editing,
    ...(transcriptPath !== undefined
      ? { transcriptPath: transcriptPath as string }
      : {}),
  };
}

function parseCache(
  context: string,
  value: unknown,
): { retention?: RecipeCacheRetention; warming?: RecipeCacheWarming } {
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, ["retention", "warming"]);
  const { retention, warming } = data;
  if (
    retention !== undefined &&
    retention !== "none" &&
    retention !== "short" &&
    retention !== "long"
  ) {
    throw new RecipeSessionConfigError(
      `${context}.retention: expected none, short or long`,
    );
  }
  if (
    warming !== undefined &&
    warming !== "off" &&
    warming !== "streaming" &&
    warming !== "idle"
  ) {
    throw new RecipeSessionConfigError(
      `${context}.warming: expected off, streaming or idle`,
    );
  }
  return {
    ...(retention !== undefined ? { retention } : {}),
    ...(warming !== undefined ? { warming } : {}),
  };
}

/** Keys are Pi's `<provider>/<model_id>`, matched case-sensitively. */
function parseCompactionModelOverrides(
  context: string,
  value: unknown,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new RecipeSessionConfigError(`${context}: expected object`);
  }
  const overrides: Record<string, unknown> = {};
  for (const [model, entry] of Object.entries(value)) {
    const slash = model.indexOf("/");
    if (
      slash <= 0 ||
      slash === model.length - 1 ||
      /[\s:]/.test(model.slice(0, slash))
    ) {
      throw new RecipeSessionConfigError(
        `${context} has invalid key "${model}": expected <provider>/<model_id>`,
      );
    }
    const entryContext = `${context}["${model}"]`;
    if (!isRecord(entry)) {
      throw new RecipeSessionConfigError(`${entryContext}: expected object`);
    }
    assertKnownKeys(entryContext, entry, [
      "reserve_tokens",
      "keep_recent_tokens",
    ]);
    const parsed = definedObject({
      reserveTokens: optionalInteger(
        entryContext,
        "reserve_tokens",
        entry.reserve_tokens,
        0,
      ),
      keepRecentTokens: optionalInteger(
        entryContext,
        "keep_recent_tokens",
        entry.keep_recent_tokens,
        0,
      ),
    });
    if (!parsed) {
      throw new RecipeSessionConfigError(
        `${entryContext}: expected reserve_tokens or keep_recent_tokens`,
      );
    }
    overrides[model] = parsed;
  }
  return overrides;
}

function parseImages(
  context: string,
  value: unknown,
): Record<string, unknown> | undefined {
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, ["auto_resize", "block_images"]);
  return definedObject({
    autoResize: optionalBoolean(context, "auto_resize", data.auto_resize),
    blockImages: optionalBoolean(context, "block_images", data.block_images),
  });
}

function parseQueueMode(
  context: string,
  key: string,
  value: unknown,
): RecipeQueueMode | undefined {
  if (value === undefined) return undefined;
  if (value !== "all" && value !== "one-at-a-time") {
    throw new RecipeSessionConfigError(
      `${context} has invalid session.${key}: expected all or one-at-a-time`,
    );
  }
  return value;
}

export function parseRecipeAgentSessionConfig(
  context: string,
  value: unknown,
): RecipeAgentSessionConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new RecipeSessionConfigError(
      `${context} has invalid session: expected object`,
    );
  }
  const unknown = Object.keys(value).filter((key) => !SESSION_KEYS.has(key));
  if (unknown.length > 0) {
    throw new RecipeSessionConfigError(
      `${context} has unsupported session key(s): ${unknown.join(", ")}`,
    );
  }

  const steeringMode = parseQueueMode(
    context,
    "steering_mode",
    value.steering_mode,
  );
  const followUpMode = parseQueueMode(
    context,
    "follow_up_mode",
    value.follow_up_mode,
  );
  const toolExecution = value.tool_execution;
  if (
    toolExecution !== undefined &&
    toolExecution !== "parallel" &&
    toolExecution !== "sequential"
  ) {
    throw new RecipeSessionConfigError(
      `${context} has invalid session.tool_execution: expected parallel or sequential`,
    );
  }
  const parsedToolExecution = toolExecution as
    RecipeToolExecutionMode | undefined;

  const settings: Record<string, unknown> = {
    ...(steeringMode ? { steeringMode } : {}),
    ...(followUpMode ? { followUpMode } : {}),
  };
  const cache =
    value.cache === undefined
      ? undefined
      : parseCache(`${context} session.cache`, value.cache);
  const compaction =
    value.compaction === undefined
      ? undefined
      : parseCompaction(`${context} session.compaction`, value.compaction);
  const contextConfig =
    value.context === undefined
      ? undefined
      : parseContext(`${context} session.context`, value.context);
  const nestedSettings = {
    retry:
      value.retry === undefined
        ? undefined
        : parseRetry(`${context} session.retry`, value.retry),
    compaction: compaction?.settings,
    images:
      value.images === undefined
        ? undefined
        : parseImages(`${context} session.images`, value.images),
  };
  Object.assign(settings, definedObject(nestedSettings));
  if (cache?.warming) settings.cacheWarming = cache.warming;

  const parsed = {
    ...(steeringMode ? { steeringMode } : {}),
    ...(followUpMode ? { followUpMode } : {}),
    ...(parsedToolExecution ? { toolExecution: parsedToolExecution } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(compaction?.instructions
      ? { compactionInstructions: compaction.instructions }
      : {}),
    ...(cache?.retention ? { cacheRetention: cache.retention } : {}),
    ...(contextConfig ? { context: contextConfig } : {}),
  };
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

export function mergeRecipeAgentSessionConfig(
  base: RecipeAgentSessionConfig | undefined,
  overlay: RecipeAgentSessionConfig | undefined,
): RecipeAgentSessionConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  const settings = mergeObjects(base.settings ?? {}, overlay.settings ?? {});
  return {
    ...base,
    ...overlay,
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

function mergeObjects(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    merged[key] =
      isRecord(merged[key]) && isRecord(value)
        ? mergeObjects(merged[key], value)
        : value;
  }
  return merged;
}
