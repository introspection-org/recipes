const SESSION_KEYS = new Set([
  "steering_mode",
  "follow_up_mode",
  "tool_execution",
  "max_concurrency",
  "retry",
  "cache",
  "compaction",
  "context",
  "images",
]);

const MAX_SESSION_CONCURRENCY = 32;

const SNAKE_CASE_KEY = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

type RecipeQueueMode = "all" | "one-at-a-time";
type RecipeCacheRetention = "none" | "short" | "long";
type RecipeCacheWarming = "off" | "streaming" | "idle";

type RecipeToolExecutionMode = "parallel" | "sequential";

/** How the model may edit its own context: not at all, with the `context` tool, in a transcript file, or in one file per entry. */
type RecipeContextEditing = "off" | "tool" | "transcript" | "files";

/** `session.context`: what each turn re-sends, kept small by the model. */
export interface RecipeContextConfig {
  /** A status line after each turn: context size, tokens and cost so far, time elapsed. */
  meter: boolean;
  editing: RecipeContextEditing;
  /** Large tool results leave the context for a file under the outputs folder. */
  offload?: RecipeContextOffload;
}

/**
 * `session.context` as one agent file wrote it: only the keys it set, so an
 * agent `from` another keeps the keys it leaves out. `offload: null` is an
 * explicit `off`. Defaults apply once, in `resolveContextConfig`.
 */
export interface RecipeContextSettings {
  meter?: boolean;
  editing?: RecipeContextEditing;
  offload?: RecipeContextOffload | null;
}

/** `session.context` with its defaults: no meter, no editing, no offload. Undefined when the agent set none. */
export function resolveContextConfig(
  settings: RecipeContextSettings | undefined,
): RecipeContextConfig | undefined {
  if (!settings) return undefined;
  return {
    meter: settings.meter ?? false,
    editing: settings.editing ?? "off",
    ...(settings.offload ? { offload: settings.offload } : {}),
  };
}

/** The sizes `session.context.offload` sets, in the block or for one model. */
export interface RecipeContextOffloadLimits {
  /** A tool result estimated above this many tokens is offloaded. */
  maxResultTokens?: number;
  /** What an offloaded result keeps in the context, in tokens: half from its start, half from its end. */
  keepTokens?: number;
}

/**
 * `session.context.offload`: `on` offloads every large result; `auto` also
 * tells the model to send output it expects to be large to the folder itself,
 * with a higher limit as the safety net.
 */
export interface RecipeContextOffload extends RecipeContextOffloadLimits {
  mode: "on" | "auto";
  /** Keyed by Pi's `<provider>/<model_id>`; each size falls back to the block's, then the default. */
  modelOverrides?: Record<string, RecipeContextOffloadLimits>;
}

const DEFAULT_OFFLOAD_MAX_RESULT_TOKENS = { on: 2000, auto: 8000 };
const DEFAULT_OFFLOAD_KEEP_TOKENS = 250;

/** The sizes that apply to `model` (`<provider>/<model_id>`): its override, else the block's, else the default. */
export function offloadLimits(
  offload: RecipeContextOffload,
  model?: string,
): Required<RecipeContextOffloadLimits> {
  const override = model ? offload.modelOverrides?.[model] : undefined;
  return {
    maxResultTokens:
      override?.maxResultTokens ??
      offload.maxResultTokens ??
      DEFAULT_OFFLOAD_MAX_RESULT_TOKENS[offload.mode],
    keepTokens:
      override?.keepTokens ?? offload.keepTokens ?? DEFAULT_OFFLOAD_KEEP_TOKENS,
  };
}

export interface RecipeAgentSessionConfig {
  steeringMode?: RecipeQueueMode;
  followUpMode?: RecipeQueueMode;
  toolExecution?: RecipeToolExecutionMode;
  /** `session.max_concurrency`: how many subagents the session runs at once. A host's own limit wins. */
  maxConcurrency?: number;
  settings?: Record<string, unknown>;
  /** `session.compaction.instructions`, for every compaction of the session. */
  compactionInstructions?: string;
  /** `session.cache.retention`, applied as the `cacheRetention` request option. */
  cacheRetention?: RecipeCacheRetention;
  /** `session.context`, applied by the context extension rather than Pi's settings; see `resolveContextConfig`. */
  context?: RecipeContextSettings;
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

function parseContext(context: string, value: unknown): RecipeContextSettings {
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, ["meter", "editing", "offload"]);
  const editing = data.editing;
  if (
    editing !== undefined &&
    editing !== "off" &&
    editing !== "tool" &&
    editing !== "transcript" &&
    editing !== "files"
  ) {
    throw new RecipeSessionConfigError(
      `${context}.editing: expected off, tool, transcript or files`,
    );
  }
  const offload = parseOffload(`${context}.offload`, data.offload);
  const meter = optionalBoolean(context, "meter", data.meter);
  return {
    ...(meter !== undefined ? { meter } : {}),
    ...(editing !== undefined ? { editing } : {}),
    ...(data.offload !== undefined ? { offload: offload ?? null } : {}),
  };
}

function parseOffloadLimits(
  context: string,
  data: Record<string, unknown>,
): RecipeContextOffloadLimits {
  const maxResultTokens = optionalInteger(
    context,
    "max_result_tokens",
    data.max_result_tokens,
    1,
  );
  const keepTokens = optionalInteger(
    context,
    "keep_tokens",
    data.keep_tokens,
    1,
  );
  return {
    ...(maxResultTokens !== undefined ? { maxResultTokens } : {}),
    ...(keepTokens !== undefined ? { keepTokens } : {}),
  };
}

function parseOffload(
  context: string,
  value: unknown,
): RecipeContextOffload | undefined {
  if (value === undefined || value === false || value === "off")
    return undefined;
  if (value === true || value === "on") return { mode: "on" };
  if (value === "auto") return { mode: "auto" };
  if (!isRecord(value)) {
    throw new RecipeSessionConfigError(
      `${context}: expected true, false, auto or a mapping`,
    );
  }
  const data = sessionObject(context, value);
  assertKnownKeys(context, data, [
    "mode",
    "max_result_tokens",
    "keep_tokens",
    "model_overrides",
  ]);
  const mode = data.mode ?? "on";
  if (mode !== "off" && mode !== "on" && mode !== "auto") {
    throw new RecipeSessionConfigError(
      `${context}.mode: expected off, on or auto`,
    );
  }
  const offload: RecipeContextOffload = {
    mode: mode === "off" ? "on" : mode,
    ...parseOffloadLimits(context, data),
  };
  if (data.model_overrides !== undefined) {
    offload.modelOverrides = parseModelOverrides(
      `${context}.model_overrides`,
      data.model_overrides,
      ["max_result_tokens", "keep_tokens"],
      (entryContext, entry) => {
        const limits = parseOffloadLimits(entryContext, entry);
        return Object.keys(limits).length > 0 ? limits : undefined;
      },
    );
  }
  for (const model of [
    undefined,
    ...Object.keys(offload.modelOverrides ?? {}),
  ]) {
    const { maxResultTokens, keepTokens } = offloadLimits(offload, model);
    if (keepTokens >= maxResultTokens) {
      throw new RecipeSessionConfigError(
        `${model ? `${context}.model_overrides["${model}"]` : context}.keep_tokens: expected less than max_result_tokens (${maxResultTokens})`,
      );
    }
  }
  return mode === "off" ? undefined : offload;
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

/**
 * `model_overrides`: keys are Pi's `<provider>/<model_id>`, matched
 * case-sensitively, and each entry sets at least one of `keys`.
 */
function parseModelOverrides<T>(
  context: string,
  value: unknown,
  keys: string[],
  parse: (
    entryContext: string,
    entry: Record<string, unknown>,
  ) => T | undefined,
): Record<string, T> {
  if (!isRecord(value)) {
    throw new RecipeSessionConfigError(`${context}: expected object`);
  }
  const overrides: Record<string, T> = {};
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
    assertKnownKeys(entryContext, entry, keys);
    const parsed = parse(entryContext, entry);
    if (parsed === undefined) {
      throw new RecipeSessionConfigError(
        `${entryContext}: expected ${keys.join(" or ")}`,
      );
    }
    overrides[model] = parsed;
  }
  return overrides;
}

function parseCompactionModelOverrides(
  context: string,
  value: unknown,
): Record<string, unknown> {
  return parseModelOverrides(
    context,
    value,
    ["reserve_tokens", "keep_recent_tokens"],
    (entryContext, entry) =>
      definedObject({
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
      }),
  );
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
  const maxConcurrency = value.max_concurrency;
  if (
    maxConcurrency !== undefined &&
    !(
      Number.isInteger(maxConcurrency) &&
      (maxConcurrency as number) >= 1 &&
      (maxConcurrency as number) <= MAX_SESSION_CONCURRENCY
    )
  ) {
    throw new RecipeSessionConfigError(
      `${context} has invalid session.max_concurrency: expected an integer from 1 to ${MAX_SESSION_CONCURRENCY}`,
    );
  }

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
    ...(maxConcurrency !== undefined
      ? { maxConcurrency: maxConcurrency as number }
      : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(compaction?.instructions
      ? { compactionInstructions: compaction.instructions }
      : {}),
    ...(cache?.retention ? { cacheRetention: cache.retention } : {}),
    ...(contextConfig ? { context: contextConfig } : {}),
  };
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/**
 * Compaction when the model edits its own context: kept on, so Pi's overflow
 * recovery still runs, and pinned at Pi 1.10's last-resort defaults so a later
 * Pi default cannot summarize what the model manages itself.
 */
const EDITING_COMPACTION = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};

/**
 * The Pi settings an embedded session applies: the agent's own, under the
 * pinned compaction when `session.context` edits. `pi --recipe` cannot set
 * settings, so it keeps the host's.
 */
export function embeddedSessionSettings(
  config: RecipeAgentSessionConfig | undefined,
): Record<string, unknown> | undefined {
  const settings = config?.settings;
  const editing = config?.context?.editing;
  if (!editing || editing === "off") return settings;
  return {
    ...settings,
    compaction: {
      ...EDITING_COMPACTION,
      ...(settings?.compaction as Record<string, unknown> | undefined),
    },
  };
}

export function mergeRecipeAgentSessionConfig(
  base: RecipeAgentSessionConfig | undefined,
  overlay: RecipeAgentSessionConfig | undefined,
): RecipeAgentSessionConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  const settings = mergeObjects(base.settings ?? {}, overlay.settings ?? {});
  const context =
    base.context && overlay.context
      ? { ...base.context, ...overlay.context }
      : (overlay.context ?? base.context);
  return {
    ...base,
    ...overlay,
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(context ? { context } : {}),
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
