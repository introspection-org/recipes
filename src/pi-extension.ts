import {
  footerSkills,
  registerSkillProgress,
  type RecipeSkills,
} from "./skill-progress.js";
import { contextToolNames, piContextManagement } from "./context/index.js";
import {
  RECIPE_SESSION_ENTRY_TYPE,
  recipeSessionChanged,
  type RecipeSessionEntry,
} from "./recipe-session-entry.js";
import { loadMemoryIndex } from "./memory.js";
import { registerMemoryContext } from "./memory-context.js";
import { DEFAULT_SUBAGENT_CONCURRENCY } from "./run-controller.js";
import {
  createAgentBatches,
  type AgentBatches,
} from "./batch/agent-batches.js";
import { runBatch } from "./batch/index.js";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  createCodemodeExtension,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { createRootInbox, createRunnerInbox } from "./child/inboxes.js";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
  createRecipeChildAgentRunner,
  promptResultText,
  type CreateRecipeChildAgentRunner,
  type RecipeChildAgentRunner,
  type RecipeChildToolEvent,
} from "./child/agent.js";
import { registerGenAiSpansFile } from "./genai-spans-file.js";
import { loadRecipeExtensionFactory } from "./recipe/extensions.js";
import {
  bindRecipeExtensionFactory,
  createRecipeExtensionSessionContext,
  createRecipeExtensionRegistrationRegistry,
  type RecipeExtensionRegistrationRegistry,
} from "./extensions.js";
import {
  ChildAgentRunStore,
  snapshotOf,
  type ChildRunSnapshot,
  type ChildToolActivity,
} from "./child/agent-store.js";
import {
  ChildCompletionQueue,
  combinedUsage,
  envelopeFromRun,
  mergePricing,
  runUsage,
  sumUsage,
  usageParts,
  renderCompletionNotice,
  usageText,
  type ChildCompletionEnvelope,
  type UsagePricing,
} from "./child/agent-completions.js";
import {
  AGENT_RUN_MESSAGE_TYPE,
  AgentMessageBus,
  renderAgentMessages,
  type AgentInbox,
  ROOT_AGENT,
  type AgentRunMessage,
  type AgentStatusNote,
} from "./child/messages.js";
import {
  AGENT_RUN_EVENT_ENTRY_TYPE,
  type AgentRunEvent,
  type AgentRunEventObserver,
  notifyAgentRunEvent,
  persistsAgentRunEvent,
  agentLine,
  runProgress,
  runTotals,
  waitedTotals,
  expandHint,
} from "./agents.js";
import { runCwd } from "./agent-tool/run-cwd.js";
import * as reviewer from "./agent-tool/reviewer.js";
import { controllerSummary } from "./child/run-summary.js";
import {
  applyStreamingEvent,
  liveUsage,
  type StreamingState,
} from "./child/streaming-usage.js";
import {
  clearMcpSession,
  clearSessionMcpCli,
  configureMcpLocalConfigPath,
  createIsolatedMcpEnvironment,
  endpointBindings,
  formatMcpConfigurationDiagnostics,
  materializeMcpSession,
  materializeSessionMcpCli,
  resolveAgentMcpSelections,
  resolveMcpSessionServers,
  stopMcpDaemon,
} from "./mcp/index.js";
import { mcpServersBehindTools } from "./mcp/policy.js";
import { clearMcpCatalogPreload, preloadMcpCatalogs } from "./mcp/catalog.js";
import {
  PLATFORM_TOOL_NAMES,
  platformToolExposure,
  type RecipeAgentDefinition,
} from "./recipe/agent.js";
import type { RecipeAgentMcp, RecipeAgentToolMode } from "./recipe/agent.js";
import { createMcpToolSet } from "./mcp/tools.js";
import {
  createMcpBehindGuard,
  hideServersBehindToolsInMessages,
  isPiMcpServerTool,
  piMcpServerRegistrations,
  serverBehindTools,
  requiredPiMcpServerIds,
  waitForPiMcpServers,
  type PiMcpServerRegistration,
  assertPiSupportsCodemode,
} from "./mcp/pi-client.js";
import {
  applyRecipeAgentPayloadPolicy,
  applyRecipeAgentModelConfigToModel,
  cloneModelForRecipe,
} from "./recipe/model.js";
import {
  resolveRecipe,
  type ResolvedRecipeAgent,
  type ResolvedRecipe,
} from "./recipe/resolve.js";
import {
  activateRecipePython,
  prepareRecipePython,
  RECIPE_PYTHON_ROOT_ENV,
  type PreparedRecipePython,
} from "./recipe/python.js";
import {
  applyRecipeSystemPrompt,
  loadRecipeSkills,
  offerOnlyRecipeSkills,
  resolveRecipeSkillCommand,
} from "./recipe/skills-prompt.js";
import {
  createAgentTool,
  type AgentRunController,
  type AgentRunSummary,
} from "./agents.js";
import {
  askUserQuestionExtension,
  wantsAskUserQuestion,
} from "./ask-user-question.js";
import {
  introspectionOpenExtension,
  wantsIntrospectionOpen,
} from "./introspection-open.js";
import {
  artifactViewerExtension,
  recipeSubcommand,
  recipeSubcommandCompletions,
  recipeSubcommandNames,
  splitRecipeSubcommand,
  wantsArtifactViewer,
} from "./artifact-viewer.js";
import {
  createRecipeClock,
  todayExtension,
  wantsToday,
  type RecipeClockOptions,
} from "./clock.js";
import {
  bindRecipeApis,
  ensureApiBindingFetch,
  installApiBindings,
  isApiBindingFetchInstalled,
  type LocalApiBinding,
} from "./api-bindings.js";
import { assertBrowserDecision } from "./browser/decision.js";
import { loadRecipeConnectors } from "./connector-tools.js";
import { createRecipeSuggestionPicker } from "./suggestion-picker.js";
import {
  createRecipeToolSearchTools,
  LEGACY_MCP_TOOL_SEARCH_NAME,
  RECIPE_TOOL_SEARCH_NAME,
  withToolExposure,
} from "./tool-search.js";

export interface RecipesExtensionOptions {
  env?: NodeJS.ProcessEnv;
  createChildAgentRunner?: CreateRecipeChildAgentRunner;
  /** Observe canonical Pi events from every child run. */
  onAgentRunEvent?: AgentRunEventObserver;
  /** The clock behind the `today` tool. Default: the host's. */
  clock?: RecipeClockOptions;
  /** Subagent runs at once; later starts queue until a run ends. Default the agent's `session.max_concurrency`, then 4. */
  subagentConcurrency?: number;
  /** The clock, in epoch ms, a batch times its rows by. Default `Date.now`. */
  batchNow?: () => number;
}

interface AgentCallParams {
  action?: string;
  id?: string;
  name?: string;
  label?: string;
  wait?: boolean;
}

/** Mid-turn completion delivery retries on this cadence until the session idles. */
const COMPLETION_DELIVERY_RETRY_MS = 100;
// The memory index, in the folder the Runtime mounts in the workspace.
const MEMORY_INDEX_PATH = "memories/MEMORY.md";

/** The widget listing running subagents above the footer. */
const AGENTS_WIDGET_KEY = "recipe-agents";
/** Published by the hosted runtime's proxy preload. */
const MANAGED_FETCH_INSTALLER_SYMBOL = Symbol.for(
  "introspection.installManagedFetch",
);
const MANAGED_EGRESS_URL_ENV = "INTROSPECTION_EGRESS_URL";
const EGRESS_PROXY_NATIVE_ENV = "INTROSPECTION_EGRESS_PROXY_NATIVE";

/**
 * Compose the process fetch: the Runtime's managed fetch over the fetch Pi
 * installs during its own bootstrap, then the API binding wrapper over both
 * while a binding is live, so the proxy sees the rewritten URL. A no-op while
 * the wrapper is the global fetch: the managed installer re-wraps any fetch it
 * did not install, which would grow the chain on every model request. Returns
 * whether an installer was present.
 */
function ensureRecipeFetch(): boolean {
  const install = Reflect.get(globalThis, MANAGED_FETCH_INSTALLER_SYMBOL);
  const managed = typeof install === "function";
  if (isApiBindingFetchInstalled()) return managed;
  if (managed) install();
  ensureApiBindingFetch();
  return managed;
}

/**
 * Managed egress with no installer means provider requests bypass credential
 * injection. A proxy-native sandbox needs no installer: the env proxy
 * injects, and Pi's dispatcher already follows it.
 */
function managedFetchMissingWarning(
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (env[EGRESS_PROXY_NATIVE_ENV]?.trim() === "1") return undefined;
  if (!env[MANAGED_EGRESS_URL_ENV]) return undefined;
  return (
    `${MANAGED_EGRESS_URL_ENV} is set but the Runtime's managed fetch is not ` +
    "installed; load proxy-preload.js through NODE_OPTIONS before starting pi"
  );
}

type RunStart = Parameters<AgentRunController["start"]>[0];

interface ChildRun extends ChildRunSnapshot {
  /** Each streaming message's usage so far, by the run that streams it: this one or one it started. */
  streaming: Map<string, StreamingState>;
  runner: RecipeChildAgentRunner;
  promise: Promise<ChildRun>;
  notifyUpdate(): void;
  /** Take the run off the session's message bus. */
  unregisterMessages(): void;
  /** Its latest `send_message` status note, and when it arrived in epoch ms. */
  statusNote?: AgentStatusNote & { at?: number };
  /** Waiting for a slot under the session's subagent limit. */
  queued?: boolean;
  /** Why it cannot carry on, while it waits for a reply (`send_message` blocked). */
  blocked?: string;
  /** Waits that also end once it is blocked. */
  blockedWaiters?: Set<() => void>;
  /** Asked when it gets its slot (`start`'s `admit`). */
  admit?: () => true | Promise<void>;
  /** Ends its wait to be admitted, when it leaves the queue. */
  leaveAdmission?: () => void;
  /** Why its work failed, as it reported (`send_message` failed). */
  reportedFailure?: string;
  /** Its messages, held until its session starts. */
  inbox: AgentInbox;
  /** A batch's row, whose completion is reported in the batch's results instead. */
  batchRow?: boolean;
}

interface RecipeLaunchState {
  key: string;
  cwd: string;
  resolvedRecipe: ResolvedRecipe;
  resolved: ResolvedRecipeAgent;
  extensionRegistrations: RecipeExtensionRegistrationRegistry;
  extensionsLoaded: boolean;
  extensionFailure?: string;
  configured: boolean;
  mcpConfigured: boolean;
  agentMcpMode: RecipeAgentToolMode;
  initialMcpToolNames: string[];
  mcpDeferredToolNames: string[];
  /** `mcp.mode: codemode`: the servers registered with Pi's MCP support. */
  piMcpServerIds: string[];
  /** Servers kept behind a tool, on Pi's MCP support in every mode. */
  piBehindServers: PiMcpServerRegistration[];
  /**
   * Required servers registered with Pi's MCP support, checked before the first
   * run: Pi connects them only once its own `session_start` ran, which the Pi CLI
   * runs after this extension's.
   */
  piRequiredMcpServerIds: string[];
  initialConnectorToolNames: string[];
  connectorToolNames: string[];
  connectorDeferredToolNames: string[];
  /** Skills the `documents` tool offers, known once the connectors load. */
  documentSkillPaths: string[];
  toolSearchRegistered: boolean;
  extensionAllowedToolNames: Set<string>;
  mcpPrivateEnv?: NodeJS.ProcessEnv;
  mcpPrivateDirectory?: string;
  mcpAmbientMcporterConfig?: string;
  python?: PreparedRecipePython;
  pythonFailure?: string;
  /** The session's API bindings, resolved and checked once the connectors load. */
  apiBindings?: LocalApiBinding[];
}

const CODEMODE_TOOL_NAME = "codemode";

class RecipeLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeLaunchError";
  }
}

function stringFlag(value: boolean | string | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function recipeNotFoundMessage(input: string, resolvedPath: string): string {
  const lines = [`Recipe "${input}" was not found.`];
  lines.push(`Resolved path: ${resolvedPath}`);
  lines.push(
    "Pass a local Recipe directory containing package.json with a pi block.",
  );
  lines.push("Then launch again with `pi --recipe <recipe>`.");
  return lines.join("\n");
}

function recipeLoadErrorMessage(input: string, reason: string): string {
  return [
    `Recipe "${input}" could not be loaded.`,
    reason,
    "Run `introspection check` from the repository for a validation report.",
  ].join("\n");
}

function modelParts(spec: string): { provider: string; model: string } {
  const index = spec.indexOf("/");
  if (index < 0) {
    throw new Error(
      `Invalid recipe model "${spec}" - expected "<provider>/<model_id>"`,
    );
  }
  return {
    provider: spec.slice(0, index),
    model: spec.slice(index + 1),
  };
}

function visibleSubagents(state: RecipeLaunchState): RecipeAgentDefinition[] {
  return [...state.resolved.subagents.values()];
}

/** Selections the agent's mode runs: outside codemode, servers behind a tool are on Pi's client instead. */
function mcpSelectionsForAgent(mcp: RecipeAgentMcp | undefined) {
  const behind = mcpServersBehindTools(mcp);
  return resolveAgentMcpSelections(mcp).filter(
    (selection) => mcp?.mode === "codemode" || !behind.has(selection.serverId),
  );
}

/** Whether Recipe extension tools may reach MCP tools on Pi's client. */
function usesPiMcp(state: RecipeLaunchState): boolean {
  return (
    state.resolved.mcp?.mode === "codemode" ||
    mcpServersBehindTools(state.resolved.mcp).size > 0
  );
}

/**
 * Outside codemode, registers the servers the agent keeps behind a tool with
 * Pi's MCP support and records the required ones.
 */
async function registerServersBehindTools(
  pi: ExtensionAPI,
  state: RecipeLaunchState,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const mcp = state.resolved.mcp;
  const behind = mcpServersBehindTools(mcp);
  if (!mcp || mcp.mode === "codemode" || behind.size === 0) return;
  const { servers } = resolveMcpSessionServers({
    cwd: state.cwd,
    manifest: state.resolved.manifest,
    agentMcp: resolveAgentMcpSelections(mcp).filter((selection) =>
      behind.has(selection.serverId),
    ),
    env,
  });
  const piServers = piMcpServerRegistrations({
    session: { version: 1, servers },
    bindings: endpointBindings(env, state.cwd),
    mcp,
    env,
  });
  for (const server of piServers) {
    pi.registerMcpServer(server.id, server.config);
  }
  state.piBehindServers = piServers;
  state.piRequiredMcpServerIds = requiredPiMcpServerIds(piServers);
}

function resolvedMcpMode(state: RecipeLaunchState): RecipeAgentToolMode {
  return state.resolved.mcp?.mode ?? "cli";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const record = asRecord(part);
      return record?.type === "text" && typeof record.text === "string"
        ? record.text
        : "";
    })
    .filter(Boolean)
    .join("\n");
}

function resultText(result: unknown): string {
  const record = asRecord(result);
  return contentText(record?.content).trim();
}

function themeFg(
  theme: { fg?: (name: ThemeColor, text: string) => string } | undefined,
  name: ThemeColor,
  text: string,
): string {
  return theme?.fg ? theme.fg(name, text) : text;
}

function themeBold(
  theme: { bold?: (text: string) => string } | undefined,
  text: string,
): string {
  return theme?.bold ? theme.bold(text) : text;
}

function truncateLine(text: string, max = 120): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > max
    ? `${singleLine.slice(0, max - 3)}...`
    : singleLine;
}

function formatAgentCall(
  args: AgentCallParams,
  theme:
    | {
        fg?: (name: ThemeColor, text: string) => string;
        bold?: (text: string) => string;
      }
    | undefined,
): string {
  const action = args.action ?? "start";
  const agent = args.name ?? args.id ?? "agent";
  const label = args.label
    ? ` ${themeFg(theme, "muted", `(${args.label})`)}`
    : "";
  return `${themeFg(theme, "toolTitle", themeBold(theme, `agent ${action}`))} ${themeFg(theme, "accent", agent)}${label}`;
}

// Stable wire value used by persisted transcripts and the renderer.
const AGENT_COMPLETIONS_TYPE = "recipe-agent-completions";

interface AgentCompletionsDetails {
  completions: ChildCompletionEnvelope[];
}

function formatDurationMs(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

/** Compact TUI rendering for a completion wake-up notice (pi-subagents style). */
function formatCompletionMessage(
  batch: readonly ChildCompletionEnvelope[],
  options: { expanded: boolean },
  theme:
    | {
        fg?: (name: ThemeColor, text: string) => string;
        bold?: (text: string) => string;
      }
    | undefined,
): string {
  const blocks = batch.map((envelope) => {
    const icon =
      envelope.status === "completed"
        ? themeFg(theme, "success", "✓")
        : themeFg(theme, "error", "✗");
    const label = envelope.label
      ? ` ${themeFg(theme, "muted", `(${envelope.label})`)}`
      : "";
    const duration =
      envelope.duration_ms !== undefined
        ? ` ${themeFg(theme, "muted", `· ${formatDurationMs(envelope.duration_ms)}`)}`
        : "";
    const usage = envelope.usage
      ? ` ${themeFg(theme, "muted", `· ${usageText(envelope.usage)}`)}`
      : "";
    let text = `${icon} ${themeBold(theme, envelope.agent)} ${themeFg(theme, "muted", envelope.id)}${label} ${themeFg(theme, "muted", envelope.status)}${duration}${usage}`;
    const preview =
      (envelope.status === "failed"
        ? (envelope.error ?? envelope.output_preview)
        : envelope.output_preview
      )?.trim() ?? "";
    const lines = preview.split("\n").filter((line) => line.trim());
    const shown = options.expanded ? lines : lines.slice(0, 1);
    for (const line of shown.length > 0 ? shown : ["(no output)"]) {
      text += `\n  ${themeFg(theme, "muted", `⎿  ${options.expanded ? line : truncateLine(line)}`)}`;
    }
    if (!options.expanded && lines.length > 1) {
      text += `\n  ${themeFg(theme, "muted", "⎿  … (expand for full output)")}`;
    }
    return text;
  });
  return blocks.join("\n");
}

/** Folds how one assistant message's model is paid for into its run's pricing. */
function notePricing(
  run: ChildRunSnapshot,
  event: unknown,
  registry: ExtensionContext["modelRegistry"],
): void {
  const record = asRecord(event);
  if (record?.type !== "message_start" && record?.type !== "message_end")
    return;
  const message = asRecord(record.message);
  if (
    message?.role !== "assistant" ||
    typeof message.provider !== "string" ||
    typeof message.model !== "string"
  )
    return;
  const model = registry.find(message.provider, message.model);
  const price = model?.cost;
  const pricing: UsagePricing = {
    subscription: model !== undefined && registry.isUsingOAuth(model),
    priced:
      price !== undefined &&
      [price.input, price.output, price.cacheRead, price.cacheWrite].some(
        (rate) => typeof rate === "number" && rate > 0,
      ),
  };
  run.pricing = mergePricing(run.pricing, pricing);
}

/** Adds an assistant message's usage, from a child's `message_end` event, to its run's. */
function addMessageUsage(run: ChildRunSnapshot, event: unknown): boolean {
  const record = asRecord(event);
  if (record?.type !== "message_end") return false;
  const message = asRecord(record.message);
  const usage = asRecord(message?.usage);
  if (message?.role !== "assistant" || !usage) return false;
  const number = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  const total = run.usage ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
  };
  run.usage = {
    input: total.input + number(usage.input),
    output: total.output + number(usage.output),
    cacheRead: total.cacheRead + number(usage.cacheRead),
    cacheWrite: total.cacheWrite + number(usage.cacheWrite),
    cost: total.cost + number(asRecord(usage.cost)?.total),
  };
  return true;
}

/**
 * `customType` of the entry that named the system prompt the model was sent,
 * when Recipes forced its prompt. Pi now renders and records the Recipe's
 * prompt in its own system messages, so no entry is written; readers of
 * older sessions (`piSessionToSpans`) still find it there.
 */
export const SENT_SYSTEM_PROMPT_ENTRY_TYPE = "sent_system_prompt";

/** Applies a streaming event to the state of the run that streams it. */
function streamFor(run: ChildRun, streamId: string, event: unknown): boolean {
  let state = run.streaming.get(streamId);
  if (!state) {
    state = {};
    run.streaming.set(streamId, state);
  }
  return applyStreamingEvent(state, event);
}

function nameList(names: string[]): string {
  return names.length > 0 ? names.join(", ") : "(none)";
}

function bulletList(items: string[]): string[] {
  return items.length > 0 ? items.map((item) => `  - ${item}`) : ["  - none"];
}

function activeRecipeTools(
  state: RecipeLaunchState,
  activeTools: string[],
): string[] {
  const active = new Set(activeTools);
  const recipeTools = new Set([
    ...state.resolved.tools,
    ...(state.resolved.subagents.size > 0 ? ["agent"] : []),
  ]);
  return [...recipeTools].filter((tool) => active.has(tool)).sort();
}

function recipeSummary(
  state: RecipeLaunchState,
  activeTools: string[],
): string {
  const subagents = visibleSubagents(state).map((agent) => agent.name);
  return [
    "Active Recipe",
    `Name: ${state.resolved.manifest.name}@${state.resolved.manifest.version}`,
    state.resolved.manifest.description
      ? `Description: ${state.resolved.manifest.description}`
      : undefined,
    `Agent: ${state.resolved.name}`,
    `Model: ${state.resolved.definition.model?.name ?? "(session default)"}`,
    `Thinking level: ${state.resolved.definition.model?.thinkingLevel ?? "(session default)"}`,
    `Subagents: ${nameList(subagents)}`,
    "",
    "Active recipe tools:",
    ...bulletList(activeRecipeTools(state, activeTools)),
    "",
    `Package extensions: ${state.resolved.extensionPaths.length}`,
    `Package prompts: ${state.resolved.promptPaths.length}`,
    "Host layer: trusted ambient Pi hooks and settings may also apply",
    "",
    `Directory: ${state.resolved.recipeDir}`,
    `Workspace: ${state.cwd}`,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function applyChildToolEvent(run: ChildRun, event: RecipeChildToolEvent): void {
  const existing = run.toolCalls.find((call) => call.id === event.id);
  if (event.type === "start") {
    if (existing) {
      existing.name = event.name;
      existing.args = event.args;
      existing.status = "running";
      existing.completedAt = undefined;
      existing.output = undefined;
      existing.error = undefined;
      return;
    }
    run.toolCalls.push({
      id: event.id,
      name: event.name,
      args: event.args,
      status: "running",
      startedAt: new Date().toISOString(),
    });
    return;
  }

  const call =
    existing ??
    (() => {
      const created: ChildToolActivity = {
        id: event.id,
        name: event.name,
        args: event.args,
        status: "running",
        startedAt: new Date().toISOString(),
      };
      run.toolCalls.push(created);
      return created;
    })();

  call.name = event.name;
  call.args = event.args;
  if (event.type === "update") {
    const text = resultText(event.partialResult);
    if (text) call.output = text;
    return;
  }

  call.completedAt = new Date().toISOString();
  call.status = event.isError ? "failed" : "completed";
  const text = resultText(event.result);
  if (text) call.output = text;
  if (event.isError) call.error = text || "Tool failed";
}

export function createRecipesExtension(
  opts: RecipesExtensionOptions = {},
): ExtensionFactory {
  const env = opts.env ?? process.env;
  const clock = createRecipeClock(opts.clock);
  const createChildAgentRunner =
    opts.createChildAgentRunner ?? createRecipeChildAgentRunner;
  let state: RecipeLaunchState | null = null;
  const contextManagement = piContextManagement();
  let lastLaunchErrorKey: string | null = null;
  let childRunIndex = 0;
  const childRuns = new Map<string, ChildRun>();
  // Labels a batch is about to start a row under: the run started under one is the batch's.
  const quietLabels = new Set<string>();
  let agentBatches: AgentBatches | undefined;
  const subagentConcurrency = () =>
    Math.max(
      1,
      opts.subagentConcurrency ??
        state?.resolved.sessionConfig?.maxConcurrency ??
        DEFAULT_SUBAGENT_CONCURRENCY,
    );
  let activeChildren = 0;
  const waitingChildren: Array<{
    run: ChildRun;
    resolve(held: boolean): void;
  }> = [];
  /** A slot for `run`, at once or once a running run ends; false when it left the queue without one. */
  const takeChildSlot = (run: ChildRun): Promise<boolean> => {
    if (activeChildren < subagentConcurrency()) {
      activeChildren += 1;
      return Promise.resolve(true);
    }
    run.queued = true;
    return new Promise((resolve) => waitingChildren.push({ run, resolve }));
  };
  const freeChildSlot = () => {
    const next = waitingChildren.shift();
    if (!next) {
      activeChildren -= 1;
      return;
    }
    next.run.queued = false;
    next.resolve(true);
  };
  /** A slot for `run` once it is also admitted; false when it left the queue without one. */
  const takeAdmittedSlot = async (run: ChildRun): Promise<boolean> => {
    for (;;) {
      if (!(await takeChildSlot(run))) return false;
      const ready = run.admit?.() ?? true;
      if (ready === true) {
        run.queued = false;
        return true;
      }
      freeChildSlot();
      // Not announced: an update wakes `ready`, which would ask again at once.
      run.queued = true;
      const left = await Promise.race([
        ready.then(() => false),
        new Promise<boolean>((resolve) => {
          run.leaveAdmission = () => resolve(true);
        }),
      ]);
      delete run.leaveAdmission;
      if (left || run.status !== "running") {
        run.queued = false;
        return false;
      }
    }
  };
  const leaveChildQueue = (run: ChildRun) => {
    run.leaveAdmission?.();
    const index = waitingChildren.findIndex((waiting) => waiting.run === run);
    if (index < 0) return;
    const [waiting] = waitingChildren.splice(index, 1);
    run.queued = false;
    waiting!.resolve(false);
  };
  // The session's agents by name, for `send_message`. Root takes a message in
  // its current wait, or as a steer or follow-up, starting a turn when idle.
  const messages = new AgentMessageBus();
  let deliverToRoot: (() => void) | undefined;
  const root = createRootInbox({
    api: () => extensionApi ?? undefined,
    session: () => sessionCtx,
    onHeld: () => deliverToRoot?.(),
  });
  const rootInbox = root.inbox;
  messages.register({
    id: ROOT_AGENT,
    name: ROOT_AGENT,
    inbox: rootInbox,
    accepting: () => true,
  });
  // Usage of runs already closed: closing a run removes it from childRuns, not its cost.
  let releaseApiBindings: (() => void) | undefined;
  // Runs restored from a previous Pi process via rehydrateChildRuns(). They
  // have no live runner: readable (status/wait) but not controllable.
  const archivedRuns = new Map<string, ChildRunSnapshot>();
  let runStore: { cwd: string; store: ChildAgentRunStore } | null = null;
  // Background completions pending delivery to the parent model.
  const completions = new ChildCompletionQueue();
  // Latest extension context, for the idle check gating completion delivery.
  let sessionCtx: Pick<ExtensionContext, "isIdle"> | null = null;
  let localAgentContext: ExtensionContext | null = null;
  // Running subagents stay in view above the footer, one line each, redrawn
  // once a second until none is running.
  let agentsWidgetTimer: NodeJS.Timeout | undefined;
  // Re-reports the step when the running count moves; set once the footer is registered.
  let refreshAgentStep: (() => void) | undefined;
  const runningAgents = () =>
    [...childRuns.values()].filter(
      (run) => run.status === "running" && !run.queued,
    ).length;
  const renderAgentsWidget = () => {
    refreshAgentStep?.();
    const ctx = localAgentContext;
    const running = [...childRuns.values()].filter(
      (run) => run.status === "running",
    );
    if (running.length === 0 && agentsWidgetTimer) {
      clearInterval(agentsWidgetTimer);
      agentsWidgetTimer = undefined;
    }
    if (!ctx?.hasUI) return;
    ctx.ui.setWidget(
      AGENTS_WIDGET_KEY,
      running.length === 0
        ? undefined
        : () => ({
            render: (width: number) =>
              running.map((run) =>
                truncateToWidth(agentLine(controllerSummary(run)), width),
              ),
            invalidate: () => {},
          }),
      { placement: "belowEditor" },
    );
  };
  /** `2 agents · ↓ 4.1k · $0.450 (sub)`: the runs in progress and their usage so far; nothing once none runs. */
  const agentsSummary = (): string | undefined => {
    const runs = [...childRuns.values()].filter(
      (run) => run.status === "running",
    );
    if (runs.length === 0) return undefined;
    // Each run counts what it reported for work it ran elsewhere, as its own line does.
    const usages = runs.map((run) => {
      const own = liveUsage(run.usage, run.streaming.values());
      return combinedUsage(runUsage(own, run.pricing), run.statusNote?.usage);
    });
    const total = sumUsage(usages);
    return [
      `${runs.length} agent${runs.length === 1 ? "" : "s"}`,
      ...(total.output_tokens > 0 ? usageParts(total) : []),
    ].join(" · ");
  };
  const watchAgents = () => {
    if (agentsWidgetTimer) return;
    agentsWidgetTimer = setInterval(renderAgentsWidget, 1000);
    agentsWidgetTimer.unref?.();
    renderAgentsWidget();
  };
  let extensionApi: ExtensionAPI | null = null;
  let sessionConfigurationError: string | null = null;
  const visibleAgentDefinitions = new Map<string, RecipeAgentDefinition>();

  function storeFor(cwd: string): ChildAgentRunStore {
    if (runStore?.cwd !== cwd) {
      runStore = { cwd, store: new ChildAgentRunStore(cwd) };
    }
    return runStore.store;
  }

  async function persistRun(cwd: string, run: ChildRunSnapshot): Promise<void> {
    try {
      await storeFor(cwd).writeStatus(snapshotOf(run));
    } catch {
      // persistence is best-effort; the live run stays authoritative
    }
  }

  function nextChildRunId(): string {
    return `agent-run-${++childRunIndex}`;
  }

  /**
   * Restore run snapshots persisted under `.pi/agents/` by a previous Pi
   * process, so run ids referenced in a resumed conversation stay resolvable.
   * A run persisted as `running` died with the old process — it is flipped to
   * `interrupted` (never silently "resumed"). Returns the number restored.
   */
  async function rehydrateChildRuns(cwd: string): Promise<number> {
    const store = storeFor(cwd);
    const persisted = await store.readPersistedSnapshots();
    let restored = 0;
    for (const snapshot of persisted) {
      const indexMatch = /^(?:agent-run|recipe-agent)-(\d+)$/.exec(snapshot.id);
      if (indexMatch) {
        childRunIndex = Math.max(childRunIndex, Number(indexMatch[1]));
      }
      if (childRuns.has(snapshot.id) || archivedRuns.has(snapshot.id)) {
        continue;
      }
      if (snapshot.status === "running") {
        snapshot.status = "interrupted";
        snapshot.completedAt = snapshot.completedAt ?? new Date().toISOString();
        snapshot.error = "Pi session restarted while the run was in flight";
        await persistRun(cwd, snapshot);
      }
      archivedRuns.set(snapshot.id, snapshot);
      restored += 1;
    }
    return restored;
  }

  function findRunSnapshot(id: string): ChildRunSnapshot | undefined {
    return childRuns.get(id) ?? archivedRuns.get(id);
  }

  const localRunController: AgentRunController = {
    list() {
      return [
        ...childRuns.values(),
        ...[...archivedRuns.values()].filter(
          (snapshot) => !childRuns.has(snapshot.id),
        ),
      ].map((run) => controllerSummary(run));
    },
    get(id) {
      const run = findRunSnapshot(id);
      return run ? controllerSummary(run) : null;
    },
    async start(input) {
      if (!state || !localAgentContext) {
        throw new Error("No recipe session is active");
      }
      const run = await runChildAgent(
        state,
        input.name,
        input.prompt,
        input.label,
        localAgentContext,
        input.onUpdate,
        input,
      );
      return controllerSummary(run);
    },
    async wait(id, signal, options) {
      const run = findRunSnapshot(id);
      if (!run) throw new Error(`Unknown agent run: ${id}`);
      if (run.status !== "running" || !childRuns.has(id)) {
        return controllerSummary(run);
      }
      await waitForRun(childRuns.get(id)!, signal, options?.orBlocked);
      return controllerSummary(findRunSnapshot(id)!);
    },
    async message(id, message) {
      if (archivedRuns.has(id) && !childRuns.has(id)) {
        throw new Error(
          `Agent run ${id} belongs to a previous Pi session and cannot be controlled`,
        );
      }
      const run = childRuns.get(id);
      if (!run) throw new Error(`Unknown agent run: ${id}`);
      if (run.status === "running") {
        // A blocked run takes this as its reply: a wait from now on waits for it again.
        delete run.blocked;
        // Its inbox keeps this behind older messages; a queued run gets it with its first prompt.
        await run.inbox.deliver({
          from: ROOT_AGENT,
          fromId: ROOT_AGENT,
          text: message,
          deliver: "steer",
        });
        return controllerSummary(run);
      }
      // Claimed, and its new turn published, before anything yields: a second caller's
      // message goes to its inbox, and a wait waits for that turn.
      run.status = "running";
      run.completedAt = undefined;
      run.error = undefined;
      run.output = undefined;
      const resumed = run.inbox.resume();
      run.promise = resumed.then(() =>
        executeChildPrompt(run, message, state?.cwd ?? process.cwd()),
      );
      void persistRun(state?.cwd ?? process.cwd(), run);
      return controllerSummary(run);
    },
    async interrupt(id) {
      if (archivedRuns.has(id) && !childRuns.has(id)) {
        throw new Error(
          `Agent run ${id} belongs to a previous Pi session and cannot be controlled`,
        );
      }
      const run = childRuns.get(id);
      if (!run) throw new Error(`Unknown agent run: ${id}`);
      if (run.status === "running") {
        const queued = run.queued;
        run.status = "interrupted";
        run.completedAt = run.completedAt ?? new Date().toISOString();
        if (queued) leaveChildQueue(run);
        else await run.runner.cancel();
        if (state) void persistRun(state.cwd, run);
      }
      return controllerSummary(run);
    },
    async close(id) {
      if (archivedRuns.has(id) && !childRuns.has(id)) {
        throw new Error(
          `Agent run ${id} belongs to a previous Pi session and cannot be controlled`,
        );
      }
      const run = childRuns.get(id);
      if (!run) throw new Error(`Unknown agent run: ${id}`);
      if (run.status === "running") {
        const queued = run.queued;
        run.status = "interrupted";
        if (queued) leaveChildQueue(run);
        else await run.runner.cancel();
        await run.promise;
      }
      await run.inbox.close();
      await run.runner.shutdown();
      run.unregisterMessages();
      childRuns.delete(id);
      return controllerSummary(run, "closed");
    },
    async shutdown() {
      await closeAllChildRuns();
    },
  };

  async function closeAllChildRuns(): Promise<void> {
    // Batches stop starting rows first, or a row closed here would make room for the next.
    const stopping = agentBatches?.stopAll();
    await Promise.all(
      [...childRuns.keys()].map((id) => localRunController.close(id)),
    );
    await stopping;
  }

  async function closeRootMcpRuntime(): Promise<void> {
    const privateEnv = state?.mcpPrivateEnv;
    const privateDirectory = state?.mcpPrivateDirectory;
    if (privateEnv) {
      clearMcpCatalogPreload(privateEnv);
      await stopMcpDaemon(privateEnv);
    }
    if (privateDirectory) {
      await rm(privateDirectory, { recursive: true, force: true });
    }
    if (state) {
      state.mcpPrivateEnv = undefined;
      state.mcpPrivateDirectory = undefined;
      if (state.mcpAmbientMcporterConfig) {
        env.MCPORTER_CONFIG = state.mcpAmbientMcporterConfig;
        state.mcpAmbientMcporterConfig = undefined;
      }
    }
  }

  // Launch selection is immutable for the lifetime of this extension. Resolved
  // values are exported below for shell tools, but must not become inputs to a
  // later session load in the same process.
  const launchRecipeDir = stringFlag(env.PI_RECIPE_DIR);
  const launchAgentName = stringFlag(env.PI_AGENT_NAME);
  const originalRecipeDirEnv = env.PI_RECIPE_DIR;
  const originalAgentNameEnv = env.PI_AGENT_NAME;

  function recipeFlag(pi: Parameters<ExtensionFactory>[0]): string | undefined {
    return stringFlag(pi.getFlag("recipe")) ?? launchRecipeDir;
  }

  // An agent name from the environment belongs to the Recipe the environment
  // names. A launch from a Recipe session's shell inherits both exported
  // values, so `--recipe <another Recipe>` there must not pick up the parent's
  // agent: it selects its own default instead.
  function selectedAgentName(
    pi: Parameters<ExtensionFactory>[0],
    cwd: string,
    recipeDir: string,
  ): string | undefined {
    const flag = stringFlag(pi.getFlag("agent"));
    if (flag) return flag;
    if (launchRecipeDir && resolve(cwd, launchRecipeDir) !== recipeDir)
      return undefined;
    return launchAgentName;
  }

  function loadState(
    pi: Parameters<ExtensionFactory>[0],
    cwd: string,
  ): RecipeLaunchState | null {
    const flag = recipeFlag(pi);
    if (!flag) return null;

    const recipeDir = resolve(cwd, flag);
    if (!existsSync(recipeDir)) {
      throw new RecipeLaunchError(recipeNotFoundMessage(flag, recipeDir));
    }
    const requestedAgentName = selectedAgentName(pi, cwd, recipeDir);
    const key = [cwd, recipeDir, requestedAgentName ?? ""].join("\0");
    if (state?.key === key) return state;

    let resolvedRecipe: ResolvedRecipe;
    let resolved: ResolvedRecipeAgent;
    try {
      resolvedRecipe = resolveRecipe({ recipeDir });
      resolved = resolvedRecipe.selectAgent(requestedAgentName);
    } catch (err) {
      throw new RecipeLaunchError(
        recipeLoadErrorMessage(
          flag,
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
    // Keep the recipe selected by CLI flags visible to shell commands and
    // recipe-authored instructions. In production `env` is process.env, so
    // built-in shell tools and child agents inherit these resolved values.
    env.PI_RECIPE_DIR = recipeDir;
    env.PI_AGENT_NAME = resolved.name;

    state = {
      key,
      cwd,
      resolvedRecipe,
      resolved,
      extensionRegistrations: createRecipeExtensionRegistrationRegistry(),
      extensionsLoaded: false,
      configured: false,
      mcpConfigured: false,
      agentMcpMode: "cli",
      initialMcpToolNames: [],
      mcpDeferredToolNames: [],
      piMcpServerIds: [],
      piBehindServers: [],
      piRequiredMcpServerIds: [],
      initialConnectorToolNames: [],
      connectorToolNames: [],
      connectorDeferredToolNames: [],
      documentSkillPaths: [],
      toolSearchRegistered: false,
      extensionAllowedToolNames: new Set([
        ...resolved.tools,
        ...(resolved.subagents.size > 0 ? ["agent"] : []),
      ]),
    };
    return state;
  }

  function safeLoadState(
    pi: Parameters<ExtensionFactory>[0],
    cwd: string,
    ctx?: Pick<ExtensionContext, "ui" | "mode">,
  ): RecipeLaunchState | null {
    try {
      return loadState(pi, cwd);
    } catch (err) {
      if (!(err instanceof RecipeLaunchError)) throw err;
      const key = [cwd, recipeFlag(pi) ?? "", err.message].join("\0");
      if (lastLaunchErrorKey !== key) {
        failRecipeSession(pi, err.message, ctx);
        lastLaunchErrorKey = key;
      } else {
        sessionConfigurationError = err.message;
        pi.setActiveTools([]);
      }
      return null;
    }
  }

  function failRecipeSession(
    pi: Parameters<ExtensionFactory>[0],
    message: string,
    ctx?: Pick<ExtensionContext, "ui" | "mode">,
  ): void {
    sessionConfigurationError = message;
    pi.setActiveTools([]);
    reportSessionFailure(`Recipe session cannot start: ${message}`, ctx);
  }

  // Print and JSON mode do not render notifications, and the agent is aborted
  // at start: without stderr the caller would see only "This operation was
  // aborted". Stdout stays reserved for the mode's own output.
  function reportSessionFailure(
    text: string,
    ctx?: Pick<ExtensionContext, "ui" | "mode">,
  ): void {
    ctx?.ui.notify(text, "warning");
    if (ctx?.mode === "json" || ctx?.mode === "print") {
      process.exitCode = 1;
      process.stderr.write(`${text}\n`);
    }
  }

  // The variables a shell activation changes, as they were before it, so
  // session_shutdown can hand the process environment back unchanged.
  let pythonEnvBeforeActivation: Map<string, string | undefined> | null = null;

  /**
   * Install the Recipe's Python environments (sync, with interpreter
   * downloads allowed) and put its shell environment in front of `env`, which
   * the built-in shell tools inherit. Fails closed: a Recipe whose declared
   * environment cannot be prepared does not start.
   */
  async function prepareRecipePythonEnvironments(
    ctx: Pick<ExtensionContext, "ui">,
    launchState: RecipeLaunchState,
  ): Promise<void> {
    if (launchState.pythonFailure) throw new Error(launchState.pythonFailure);
    if (!launchState.python) {
      try {
        launchState.python = await prepareRecipePython(
          launchState.resolved.recipeDir,
          {
            mode: "sync",
            allowPythonDownloads: true,
            env,
            ...(stringFlag(env[RECIPE_PYTHON_ROOT_ENV])
              ? { environmentRoot: stringFlag(env[RECIPE_PYTHON_ROOT_ENV]) }
              : {}),
            onSync: (event) =>
              ctx.ui.notify(
                event.firstBuild
                  ? `Python: downloading packages for ${event.owner} (first build, this can take a minute)`
                  : `Python: updating packages for ${event.owner} to match its uv.lock`,
                "info",
              ),
          },
        );
      } catch (error) {
        launchState.pythonFailure =
          error instanceof Error ? error.message : String(error);
        throw error;
      }
    }
    const activation = launchState.python.recipe?.activation;
    if (!activation) return;
    if (!pythonEnvBeforeActivation) {
      const keys = new Set([
        ...Object.keys(activation.set),
        ...activation.unset,
        Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH",
      ]);
      pythonEnvBeforeActivation = new Map(
        [...keys].map((key) => [key, env[key]]),
      );
    }
    activateRecipePython(env, activation);
  }

  function restorePythonActivation(): void {
    if (!pythonEnvBeforeActivation) return;
    for (const [key, value] of pythonEnvBeforeActivation) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    pythonEnvBeforeActivation = null;
  }

  async function loadRecipeExtensions(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    launchState: RecipeLaunchState,
  ): Promise<void> {
    if (launchState.extensionFailure) {
      throw new Error(launchState.extensionFailure);
    }
    if (launchState.extensionsLoaded) return;
    // Pi cannot unload registrations made by an earlier factory if a later
    // factory fails. Mark the closure attempted before execution so the same
    // live runner never retries a partially installed closure.
    launchState.extensionsLoaded = true;
    for (const tool of pi.getAllTools()) {
      launchState.extensionRegistrations.claim("tool", tool.name, "<host>");
    }
    let loadedCount = 0;
    if (launchState.resolved.toolPolicy?.mode === "cli")
      throw new Error(
        "tools.mode cli serves first-party tools to the tools command, which this Pi extension host does not provide yet; use tools or codemode here",
      );
    try {
      const connectors = await loadRecipeConnectors(
        launchState.resolved.manifest,
        launchState.resolved.tools,
        {
          recipeDir: launchState.resolved.recipeDir,
          env,
          cwd: launchState.cwd,
          ...(launchState.python
            ? { python: launchState.python.packages }
            : {}),
          exposure: (name) =>
            platformToolExposure(launchState.resolved.toolPolicy, name),
          clock,
          ...(launchState.resolved.wildcardTools
            ? { wildcardTools: launchState.resolved.wildcardTools }
            : {}),
          decision: launchState.resolved.modelConfig?.decision,
        },
      );
      // Bound hosts must be in front of the fetch before any factory runs: a
      // channel adapter may capture it while its extension loads.
      const bound = bindRecipeApis({
        owner: `Recipe ${launchState.resolved.manifest.name}`,
        cwd: launchState.cwd,
        recipeDir: launchState.resolved.recipeDir,
        declaredHosts: connectors.hosts,
        env,
      });
      launchState.apiBindings = bound.bindings;
      releaseApiBindings = bound.release;
      launchState.initialConnectorToolNames =
        connectors.loadout.initialActiveToolNames;
      if (launchState.resolved.toolPolicy?.mode === "codemode") {
        // First-party tools in codemode need the codemode tool even with no MCP server.
        assertPiSupportsCodemode("tools.mode codemode");
        if (!pi.getAllTools().some((tool) => tool.name === CODEMODE_TOOL_NAME))
          await createCodemodeExtension({ models: false })(pi);
        launchState.initialConnectorToolNames = [
          ...launchState.initialConnectorToolNames,
          CODEMODE_TOOL_NAME,
        ];
        launchState.extensionAllowedToolNames.add(CODEMODE_TOOL_NAME);
      }
      launchState.connectorToolNames = connectors.loadout.toolNames;
      launchState.connectorDeferredToolNames =
        connectors.loadout.deferredToolNames;
      launchState.documentSkillPaths = connectors.skillPaths;
      if (launchState.connectorDeferredToolNames.length > 0) {
        launchState.extensionRegistrations.claim(
          "tool",
          RECIPE_TOOL_SEARCH_NAME,
          "<host>",
        );
      }
      for (const toolName of connectors.loadout.toolNames) {
        launchState.extensionAllowedToolNames.add(toolName);
      }
      for (const connector of connectors.extensions) {
        const factory = bindRecipeExtensionFactory(
          connector.factory,
          createRecipeExtensionSessionContext({
            recipe: launchState.resolved.manifest.name,
            agent: launchState.resolved.name,
            role: "root",
            ...(launchState.python
              ? { python: launchState.python.packages }
              : {}),
          }),
          launchState.extensionRegistrations,
          connector.owner,
          launchState.extensionAllowedToolNames,
          usesPiMcp(launchState),
        );
        await factory(pi);
      }
      for (const extensionPath of launchState.resolved.extensionPaths) {
        const factory = bindRecipeExtensionFactory(
          await loadRecipeExtensionFactory(
            launchState.resolved.recipeDir,
            extensionPath,
          ),
          createRecipeExtensionSessionContext({
            recipe: launchState.resolved.manifest.name,
            agent: launchState.resolved.name,
            role: "root",
            ...(launchState.python
              ? { python: launchState.python.packages }
              : {}),
          }),
          launchState.extensionRegistrations,
          extensionPath,
          launchState.extensionAllowedToolNames,
          usesPiMcp(launchState),
        );
        await withToolExposure(factory, (name) =>
          platformToolExposure(launchState.resolved.toolPolicy, name),
        )(pi);
        loadedCount += 1;
      }
      // The first-party ask_user_question tool loads after the Recipe's own
      // extensions, so a Recipe that still ships its own keeps it.
      if (wantsAskUserQuestion(launchState.resolved.tools)) {
        await askUserQuestionExtension(
          launchState.extensionRegistrations,
          env,
        )(pi);
      }
      if (wantsIntrospectionOpen(launchState.resolved.tools)) {
        await introspectionOpenExtension(
          launchState.extensionRegistrations,
          env,
        )(pi);
      }
      if (wantsToday(launchState.resolved.tools)) {
        await todayExtension(clock, launchState.extensionRegistrations)(pi);
      }
      // Likewise the first-party artifact viewer (show_artifact and /recipe view).
      if (wantsArtifactViewer(launchState.resolved.tools)) {
        await artifactViewerExtension(
          launchState.extensionRegistrations,
          {},
          launchState.resolved.tools,
          env,
        )(pi);
      }
    } catch (error) {
      launchState.extensionFailure =
        error instanceof Error ? error.message : String(error);
      throw error;
    }
    if (launchState.resolved.extensionPaths.length > 0) {
      ctx.ui.notify(
        `Recipe extensions: ${loadedCount}/${launchState.resolved.extensionPaths.length} loaded`,
        "info",
      );
    }
  }

  async function configureSession(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    launchState: RecipeLaunchState,
  ): Promise<void> {
    if (launchState.configured) return;

    const unsupportedPortableConfig = [
      launchState.resolved.modelConfig?.streamOptions
        ? "ai.options (or legacy model request options)"
        : undefined,
      contextManagement.unapplied(launchState.resolved.sessionConfig),
    ].filter((value): value is string => Boolean(value));
    if (unsupportedPortableConfig.length > 0) {
      throw new Error(
        `Pi's extension API cannot apply Recipe ${unsupportedPortableConfig.join(
          " and ",
        )}; use the embedded Recipe session API until Pi exposes request-default and session-policy setters`,
      );
    }

    const labelParts = [
      `${launchState.resolved.manifest.name}@${launchState.resolved.manifest.version}`,
      `agent:${launchState.resolved.name}`,
    ].filter(Boolean);
    pi.setSessionName(labelParts.join(" "));
    const recipeEntry: RecipeSessionEntry = {
      recipe_dir: launchState.resolved.recipeDir,
      agent: launchState.resolved.name,
      package: launchState.resolved.manifest.name,
      version: launchState.resolved.manifest.version,
    };
    try {
      if (
        recipeSessionChanged(
          ctx.sessionManager?.getEntries?.() ?? [],
          recipeEntry,
        )
      ) {
        pi.appendEntry(RECIPE_SESSION_ENTRY_TYPE, recipeEntry);
      }
    } catch {
      // A session that can't record its Recipe still runs; continuing it just needs --recipe again.
    }

    // The session starts on the first of `ai.model` and `ai.fallbacks` this host can serve.
    const fallbacks = launchState.resolved.modelConfig?.fallbacks ?? [];
    let failure: string | undefined;
    let started = false;
    for (const spec of [launchState.resolved.modelSpec, ...fallbacks]) {
      const { provider, model } = modelParts(spec);
      const lookupProvider = provider === "gemini" ? "google" : provider;
      const registeredModel = ctx.modelRegistry.find(lookupProvider, model);
      if (!registeredModel) {
        failure ??= `Recipe model is not available: ${spec}`;
        continue;
      }
      const resolvedModel = cloneModelForRecipe(registeredModel);
      applyRecipeAgentModelConfigToModel(
        resolvedModel,
        launchState.resolved.modelConfig,
      );
      if (await pi.setModel(resolvedModel)) {
        started = true;
        break;
      }
      failure ??= `Recipe model has no configured API key: ${spec}`;
    }
    if (!started) {
      throw new Error(
        fallbacks.length > 0
          ? `${failure}; none of its fallbacks can start either: ${fallbacks.join(", ")}`
          : failure,
      );
    }

    await assertBrowserDecision(ctx.modelRegistry, launchState.resolved);

    if (launchState.resolved.thinkingLevel) {
      pi.setThinkingLevel(launchState.resolved.thinkingLevel);
    }

    // First-party tools a host or Recipe extension registered (`web_search`)
    // whose exposure keeps them undeclared.
    const undeclaredExtensionTools = pi
      .getAllTools()
      .filter(
        (tool) =>
          tool.exposure !== "direct" &&
          (PLATFORM_TOOL_NAMES as readonly string[]).includes(tool.name) &&
          launchState.resolved.tools.includes(tool.name) &&
          !launchState.connectorToolNames.includes(tool.name),
      );
    const deferredToolNames = [
      ...launchState.connectorDeferredToolNames,
      ...launchState.mcpDeferredToolNames,
      ...undeclaredExtensionTools
        .filter((tool) => tool.exposure === "deferred")
        .map((tool) => tool.name),
    ];
    if (deferredToolNames.length > 0 && !launchState.toolSearchRegistered) {
      const toolSearchTools = createRecipeToolSearchTools(
        pi,
        launchState.mcpDeferredToolNames.length > 0,
        (tool) =>
          serverBehindTools(launchState.piBehindServers, tool) !== undefined,
      );
      for (const toolSearch of toolSearchTools) {
        launchState.extensionAllowedToolNames.add(toolSearch.name);
        pi.registerTool(toolSearch);
      }
      launchState.toolSearchRegistered = true;
    }
    const registeredTools = new Set(pi.getAllTools().map((tool) => tool.name));
    // A tool `include: ["*"]` added that the host does not offer is left out.
    const unavailable = new Set(
      launchState.resolved.wildcardTools?.filter(
        (name) => !registeredTools.has(name),
      ),
    );
    const activeTools = new Set([
      ...contextToolNames(launchState.resolved.sessionConfig),
      ...launchState.resolved.tools.filter(
        (tool) =>
          !launchState.connectorToolNames.includes(tool) &&
          !undeclaredExtensionTools.some((entry) => entry.name === tool) &&
          !unavailable.has(tool),
      ),
      ...launchState.initialConnectorToolNames,
      ...(launchState.resolved.subagents.size > 0 ? ["agent"] : []),
      ...launchState.initialMcpToolNames,
      // Eager tools of servers already connected; one connecting later is
      // activated by Pi when it registers.
      ...pi
        .getAllTools()
        .filter(
          (tool) =>
            tool.exposure === "direct" &&
            launchState.piMcpServerIds.some((id) =>
              isPiMcpServerTool(tool, id),
            ),
        )
        .map((tool) => tool.name),
      ...(deferredToolNames.length > 0 ? [RECIPE_TOOL_SEARCH_NAME] : []),
      ...(launchState.mcpDeferredToolNames.length > 0
        ? [LEGACY_MCP_TOOL_SEARCH_NAME]
        : []),
    ]);
    const missingTools = [...activeTools].filter(
      (name) => !registeredTools.has(name),
    );
    if (missingTools.length > 0) {
      throw new Error(
        `Recipe agent "${launchState.resolved.name}" declares unavailable tool(s): ${missingTools.join(", ")}`,
      );
    }
    pi.setActiveTools([...activeTools]);
    launchState.configured = true;
    sessionConfigurationError = null;
  }

  async function configureMcp(
    pi: ExtensionAPI,
    launchState: RecipeLaunchState,
    ctx: Pick<ExtensionContext, "ui">,
  ): Promise<void> {
    if (launchState.mcpConfigured) return;
    launchState.agentMcpMode = resolvedMcpMode(launchState);
    launchState.initialMcpToolNames = [];
    launchState.mcpDeferredToolNames = [];
    launchState.piMcpServerIds = [];
    launchState.piBehindServers = [];
    configureMcpLocalConfigPath({
      cwd: launchState.cwd,
      recipeDir: launchState.resolved.recipeDir,
      env,
    });
    await registerServersBehindTools(pi, launchState, env);

    if (launchState.agentMcpMode === "cli") {
      const mcpSelections = mcpSelectionsForAgent(launchState.resolved.mcp);
      if (mcpSelections.length === 0) {
        await clearMcpSession(env, launchState.cwd);
        launchState.mcpConfigured = true;
        return;
      }
      const [, session] = await Promise.all([
        materializeSessionMcpCli({
          cwd: launchState.cwd,
          env,
        }),
        materializeMcpSession({
          cwd: launchState.cwd,
          manifest: launchState.resolved.manifest,
          agentMcp: mcpSelections,
          env,
        }),
      ]);
      if (session.servers.length > 0) {
        void preloadMcpCatalogs({ env }).catch((error) => {
          console.warn(
            `Recipe MCP catalog preload failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
        ctx.ui.notify(
          `Recipe MCP: ${session.servers.length} server(s) configured; runtime warming in background`,
          "info",
        );
      } else {
        const detail = formatMcpConfigurationDiagnostics(
          session.diagnostics ?? [],
        );
        ctx.ui.notify(
          [
            "Recipe MCP: no servers are available to this agent. Check package policy and .pi/mcp.local.json.",
            ...(detail ? ["", detail] : []),
          ].join("\n"),
          "warning",
        );
      }
      const detail = formatMcpConfigurationDiagnostics(
        session.diagnostics ?? [],
      );
      if (session.servers.length > 0 && detail) {
        ctx.ui.notify(
          [
            "Recipe MCP: some configured servers or tools were filtered.",
            "",
            detail,
          ].join("\n"),
          "warning",
        );
      }
      launchState.mcpConfigured = true;
      return;
    }

    const clearedCli = await clearSessionMcpCli(env, launchState.cwd);
    launchState.mcpAmbientMcporterConfig = clearedCli.previousMcporterConfig;
    const rootMcp = launchState.resolved.mcp;
    const rootSelections = mcpSelectionsForAgent(launchState.resolved.mcp);
    if (!rootMcp || rootSelections.length === 0) {
      launchState.mcpConfigured = true;
      return;
    }

    const privateRuntime = await createIsolatedMcpEnvironment(env);
    launchState.mcpPrivateEnv = privateRuntime.env;
    launchState.mcpPrivateDirectory = privateRuntime.directory;
    if (launchState.agentMcpMode === "codemode") {
      // The Pi CLI's built-in MCP support connects these servers.
      const session = await materializeMcpSession({
        cwd: launchState.cwd,
        manifest: launchState.resolved.manifest,
        agentMcp: rootSelections,
        env: privateRuntime.env,
        mcporterConfigPath: privateRuntime.mcporterConfigPath,
      });
      const piServers = piMcpServerRegistrations({
        session,
        bindings: endpointBindings(privateRuntime.env, launchState.cwd),
        mcp: rootMcp,
        env,
      });
      for (const server of piServers) {
        pi.registerMcpServer(server.id, server.config);
      }
      if (
        piServers.length > 0 &&
        !pi.getAllTools().some((tool) => tool.name === CODEMODE_TOOL_NAME)
      ) {
        await createCodemodeExtension({ models: false })(pi);
      }
      launchState.piRequiredMcpServerIds = requiredPiMcpServerIds(piServers);
      launchState.piMcpServerIds = piServers.map((server) => server.id);
      launchState.piBehindServers = piServers.filter((server) => server.behind);
      if (piServers.length > 0) {
        launchState.initialMcpToolNames = [CODEMODE_TOOL_NAME];
        launchState.extensionAllowedToolNames.add(CODEMODE_TOOL_NAME);
      }
      ctx.ui.notify(
        `Recipe MCP codemode: ${piServers.length} server(s) registered with Pi's MCP support`,
        "info",
      );
      launchState.mcpConfigured = true;
      return;
    }
    try {
      const session = await materializeMcpSession({
        cwd: launchState.cwd,
        manifest: launchState.resolved.manifest,
        agentMcp: rootSelections,
        env: privateRuntime.env,
        mcporterConfigPath: privateRuntime.mcporterConfigPath,
      });
      if (session.servers.length === 0) {
        const detail = formatMcpConfigurationDiagnostics(
          session.diagnostics ?? [],
        );
        ctx.ui.notify(
          [
            "Recipe MCP tools: no servers are available to the root agent.",
            ...(detail ? ["", detail] : []),
          ].join("\n"),
          "warning",
        );
        launchState.mcpConfigured = true;
        return;
      }
      const catalogs = await preloadMcpCatalogs({
        env: privateRuntime.env,
        allowPartial: true,
      });
      const materialized = createMcpToolSet({
        session,
        catalogs,
        mcp: rootMcp,
        env: privateRuntime.env,
      });
      const existing = new Set(pi.getAllTools().map((tool) => tool.name));
      for (const tool of materialized.tools) {
        if (existing.has(tool.name)) {
          throw new Error(
            `Cannot register MCP tool '${tool.name}': the Pi tool name is already in use.`,
          );
        }
      }
      for (const tool of materialized.tools) pi.registerTool(tool);
      const registered = new Set(pi.getAllTools().map((tool) => tool.name));
      const missing = materialized.tools
        .map((tool) => tool.name)
        .filter((name) => !registered.has(name));
      if (missing.length > 0) {
        throw new Error(
          `Pi did not register MCP tool(s): ${missing.join(", ")}`,
        );
      }
      launchState.initialMcpToolNames = materialized.initialActiveToolNames;
      launchState.mcpDeferredToolNames = materialized.deferredToolNames;
      for (const toolName of materialized.toolNames) {
        launchState.extensionAllowedToolNames.add(toolName);
      }
      ctx.ui.notify(
        `Recipe MCP tools: ${materialized.toolNames.length} registered, ${materialized.initialActiveToolNames.length} initially active${
          materialized.deferredToolNames.length > 0
            ? `, ${materialized.deferredToolNames.length} deferred`
            : ""
        }`,
        "info",
      );
      const diagnostics = [
        ...formatMcpConfigurationDiagnostics(session.diagnostics ?? [])
          .split("\n")
          .filter(Boolean),
        ...materialized.diagnostics,
      ];
      if (diagnostics.length > 0) {
        ctx.ui.notify(
          [
            "Recipe MCP: some configured tools were unavailable.",
            "",
            ...diagnostics,
          ].join("\n"),
          "warning",
        );
      }
      launchState.mcpConfigured = true;
    } catch (error) {
      clearMcpCatalogPreload(privateRuntime.env);
      await stopMcpDaemon(privateRuntime.env);
      await rm(privateRuntime.directory, { recursive: true, force: true });
      launchState.mcpPrivateEnv = undefined;
      launchState.mcpPrivateDirectory = undefined;
      throw error;
    }
  }

  async function runChildAgent(
    launchState: RecipeLaunchState,
    agentName: string,
    prompt: string,
    label: string | undefined,
    ctx: ExtensionContext,
    onUpdate?: (summary: AgentRunSummary) => void | Promise<void>,
    { cwd: requestedCwd, admit, review }: Partial<RunStart> = {},
  ): Promise<ChildRun> {
    if (label !== undefined && messages.hasName(label)) {
      throw new Error(
        `An agent named "${label}" is already running in this session; pick another label.`,
      );
    }
    const where = runCwd(launchState.cwd, requestedCwd);
    const id = nextChildRunId();
    const inbox = createRunnerInbox(() => run!.runner);
    // `notifyUpdate` reads it and can run before the run record exists.
    // eslint-disable-next-line prefer-const
    let run: ChildRun | undefined;
    const notifyUpdate = () => {
      watchAgents();
      if (!run || !onUpdate) return;
      try {
        void Promise.resolve(onUpdate(controllerSummary(run))).catch(() => {});
      } catch {
        // Detached runs can outlive the parent tool call. Late UI updates are
        // cosmetic and must not stop the child or completion delivery.
      }
    };
    const recordRunEvent = (envelope: AgentRunEvent) => {
      notifyAgentRunEvent(opts.onAgentRunEvent, envelope);
      // Streaming updates reach the observer above but are not appended: the
      // end events carry their final content.
      if (!persistsAgentRunEvent(envelope)) return;
      // Custom entries join Pi's canonical session event stream without
      // entering model context. JSON mode serializes the resulting single
      // `entry_appended` event through Pi's guarded output writer.
      try {
        extensionApi?.appendEntry(AGENT_RUN_EVENT_ENTRY_TYPE, envelope);
      } catch {
        // Event capture is auxiliary. Session persistence failures must not
        // change the outcome of the child work being observed.
      }
    };
    const runner = createChildAgentRunner({
      messages: { bus: messages, id, inbox },
      recipe: reviewer.reviewerRecipe(launchState.resolvedRecipe, review),
      ...(review ? { apiBindings: reviewer.REVIEWER_API_BINDINGS } : {}),
      workspaceDir: where.cwd,
      env,
      agentName,
      modelRegistry: ctx.modelRegistry,
      agentRunId: id,
      // Runs the child starts in turn arrive already attributed to it, and their usage counts as its own.
      onAgentRunEvent(envelope) {
        if (run) {
          notePricing(run, envelope.event, ctx.modelRegistry);
          const started = streamFor(run, envelope.agent_run_id, envelope.event);
          if (addMessageUsage(run, envelope.event) || started) notifyUpdate();
        }
        recordRunEvent(envelope);
      },
      onEvent(event) {
        if (!run) return;
        notePricing(run, event, ctx.modelRegistry);
        const started = streamFor(run, run.id, event);
        if (addMessageUsage(run, event) || started) notifyUpdate();
        recordRunEvent({
          type: "agent_run_event",
          agent_run_id: run.id,
          parent_agent_run_id: "root",
          agent_name: run.agent,
          invocation_name: run.agent,
          depth: 1,
          event,
        });
      },
      onAssistantMessage(text, stream) {
        if (!run) return;
        if (stream === "delta") {
          run.output = `${run.output ?? ""}${text}`;
        } else if (!run.output?.trim()) {
          run.output = text;
        }
        notifyUpdate();
      },
      onToolEvent(event) {
        if (!run) return;
        applyChildToolEvent(run, event);
        notifyUpdate();
      },
    });
    run = {
      id,
      agent: agentName,
      label,
      prompt,
      status: "running",
      startedAt: new Date().toISOString(),
      toolCalls: [],
      streaming: new Map(),
      ...(where.shown ? { cwd: where.shown } : {}),
      runner,
      promise: Promise.resolve(undefined as never),
      notifyUpdate,
      inbox,
      ...(admit ? { admit } : {}),
      // The batch marked this label for the run it is about to start; no later run inherits it.
      ...(label !== undefined && quietLabels.delete(label)
        ? { batchRow: true }
        : {}),
      unregisterMessages: messages.register({
        id,
        ...(label !== undefined ? { name: label } : {}),
        inbox,
        accepting: () => run!.status === "running",
        setStatus(note) {
          const current = run as ChildRun;
          // A note without usage keeps the last reported total.
          const usage = note.usage ?? current.statusNote?.usage;
          current.statusNote = {
            text: note.text,
            at: Date.now(),
            ...(usage ? { usage } : {}),
          };
          current.notifyUpdate();
        },
        setBlocked(reason) {
          const current = run as ChildRun;
          if (reason === undefined) delete current.blocked;
          else current.blocked = reason;
          if (reason !== undefined)
            for (const wake of current.blockedWaiters ?? []) wake();
          current.notifyUpdate();
        },
        setFailed(reason) {
          const current = run as ChildRun;
          current.reportedFailure = reason;
          current.notifyUpdate();
        },
      }),
    };
    // Registered before the first update, so the widget sees it running and keeps its timer.
    childRuns.set(id, run);
    notifyUpdate();
    void persistRun(launchState.cwd, run);
    run.promise = executeChildPrompt(run, prompt, launchState.cwd);
    return run;
  }

  function executeChildPrompt(
    run: ChildRun,
    prompt: string,
    cwd: string,
  ): Promise<ChildRun> {
    return (async () => {
      let held = false;
      try {
        held = await takeAdmittedSlot(run);
        // Closed or interrupted while it waited for a slot.
        if (!held || run.status !== "running") return run;
        run.notifyUpdate();
        await run.runner.start();
        // Messages sent before the session was up come with its first prompt.
        const early = await run.inbox.started();
        if (run.status !== "running") {
          await run.inbox.turnEnded(early);
          return run;
        }
        const result = await run.runner.prompt(
          early.length > 0
            ? `${prompt}\n\n${renderAgentMessages(early)}`
            : prompt,
        );
        const finalOutput = promptResultText(result);
        // The streamed buffer spans every turn the child took (a nested
        // child also takes a turn per batch of its own results), so the
        // final answer replaces it.
        run.output = finalOutput || "(no final response)";
        if (run.status === "running") run.status = "completed";
      } catch (err) {
        if (run.status !== "interrupted") {
          run.status = "failed";
          run.error = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (held) freeChildSlot();
        run.completedAt = new Date().toISOString();
        // A message cut off before its end has no real total to replace its estimate.
        run.streaming.clear();
        // Queue the parent wake-up BEFORE persisting. The deliverer reads the
        // in-memory queue (not disk), so enqueuing first makes a persisted
        // status.json imply the completion is already queued — closing a race
        // where the agent_end poke could observe the run's status.json but hit
        // an empty queue, deferring delivery to the full batch window. It also
        // still notifies if the disk write fails. Wait and terminal status
        // reads acknowledge it back out.
        const envelope = envelopeFromRun(run, run.statusNote?.usage);
        // A batch row is reported in its batch's results, not on its own.
        if (envelope && !run.batchRow) completions.enqueue(envelope);
        run.notifyUpdate();
        await persistRun(cwd, run);
      }
      return run;
    })();
  }

  async function waitForRun(
    run: ChildRun,
    signal?: AbortSignal,
    orBlocked = false,
  ): Promise<void> {
    if (signal?.aborted || (orBlocked && run.blocked !== undefined)) return;
    let onAbort: () => void = () => {};
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    let onBlocked: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      onBlocked = resolve;
      if (orBlocked) (run.blockedWaiters ??= new Set()).add(onBlocked);
    });
    await Promise.race([run.promise, aborted, blocked]);
    signal?.removeEventListener("abort", onAbort);
    run.blockedWaiters?.delete(onBlocked);
  }

  return (pi) => {
    extensionApi = pi;
    const startMemory = registerMemoryContext(pi, MEMORY_INDEX_PATH, (cwd) =>
      loadMemoryIndex({ cwd, indexPath: MEMORY_INDEX_PATH }),
    );
    // Deliver queued background completions by waking the parent model with
    // a triggerTurn message. Delivery only happens when the session is
    // genuinely idle: a message queued while the parent turn is streaming
    // (or tearing down at the agent_end boundary) would be stranded in pi's
    // queues, and holding until idle also gives synchronous readers
    // (wait or terminal status) time to acknowledge results
    // the model already saw. While mid-turn, retry on a short timer armed by
    // the agent_end poke.
    let deliveryRetryTimer: NodeJS.Timeout | null = null;
    const deliverCompletions = () => {
      if (deliveryRetryTimer) {
        clearTimeout(deliveryRetryTimer);
        deliveryRetryTimer = null;
      }
      if (!completions.hasPending() && !rootInbox.needsTurn()) return;
      // The retry timer can outlive this extension instance across a reload,
      // where pi API calls throw as stale. Never crash the timer callback;
      // the reload rebuilds run state and drops the batch with it.
      try {
        if (!(sessionCtx?.isIdle?.() ?? true)) {
          deliveryRetryTimer = setTimeout(
            deliverCompletions,
            COMPLETION_DELIVERY_RETRY_MS,
          );
          deliveryRetryTimer.unref?.();
          return;
        }
        // Follow-ups held while root was busy, in send order, go the same idle-gated way.
        root.flush().catch(() => {});
        const batch = completions.consumeBatch();
        if (batch.length === 0) return;
        pi.sendMessage(
          {
            customType: AGENT_COMPLETIONS_TYPE,
            content: renderCompletionNotice(batch),
            display: true,
            details: { completions: batch } satisfies AgentCompletionsDetails,
          },
          // followUp keeps a wake race-safe: if a user turn started between
          // the idle check and here, the notice queues behind it.
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch {
        // swallow — see above
      }
    };
    completions.setDeliverer(deliverCompletions);
    deliverToRoot = deliverCompletions;

    pi.on("message_end", (event) => {
      const message = event.message as {
        customType?: string;
        details?: unknown;
      };
      if (message.customType === AGENT_RUN_MESSAGE_TYPE)
        rootInbox.read(message.details as AgentRunMessage);
    });

    pi.on("agent_end", (_event, ctx) => {
      sessionCtx = ctx;
      if (rootInbox.needsTurn()) deliverCompletions();
      else completions.poke();
    });

    // Rendered from the session's entries for now; these should become
    // `instrumentSession` spans: https://github.com/introspection-org/recipes/issues/340
    registerGenAiSpansFile(pi, env);
    void createMcpBehindGuard(() => state?.piBehindServers ?? [])(pi);

    pi.on("before_provider_request", (event, ctx) => {
      ensureRecipeFetch();
      if (!state || !ctx.model) return undefined;
      return applyRecipeAgentPayloadPolicy(
        event.payload,
        ctx.model,
        state.resolved.modelConfig,
      );
    });

    pi.registerMessageRenderer<AgentRunMessage>(
      AGENT_RUN_MESSAGE_TYPE,
      (message, _options, theme) => {
        const sent = message.details as AgentRunMessage | undefined;
        if (!sent) return undefined;
        return new Text(
          `${theme.fg("accent", `message from ${sent.from}`)} ${theme.fg("muted", sent.fromId)}\n${sent.text}`,
          0,
          0,
        );
      },
    );

    pi.registerMessageRenderer<AgentCompletionsDetails>(
      AGENT_COMPLETIONS_TYPE,
      (message, options, theme) => {
        const batch = (message.details as AgentCompletionsDetails | undefined)
          ?.completions;
        if (!batch?.length) return undefined;
        return new Text(formatCompletionMessage(batch, options, theme), 0, 0);
      },
    );

    pi.registerFlag("recipe", {
      description:
        "Recipe folder, installed recipe name, or installed recipe source to use for this Pi session",
      type: "string",
    });
    pi.registerFlag("agent", {
      description: "Agent to use",
      type: "string",
    });

    pi.registerCommand("recipe", {
      description:
        "Inspect or reload the active recipe; view or close an artifact when the agent shows them",
      getArgumentCompletions: (prefix) => {
        const items = [
          ...(!prefix.includes(" ") && "reload".startsWith(prefix.trim())
            ? [
                {
                  value: "reload",
                  label: "reload",
                  description: "Reload the active recipe",
                },
              ]
            : []),
          ...recipeSubcommandCompletions(pi, prefix, process.cwd()),
        ];
        return items.length > 0 ? items : null;
      },
      handler: async (args, ctx) => {
        const action = args.trim();
        // Optional built-ins (the artifact viewer's `view` and `close`) add
        // subcommands here rather than top-level commands of their own.
        const { name, args: rest } = splitRecipeSubcommand(action);
        const subcommand = recipeSubcommand(pi, name);
        if (subcommand) {
          await subcommand(rest, ctx);
          return;
        }
        if (action === "reload") {
          const launchState = safeLoadState(pi, ctx.cwd, ctx);
          if (!launchState) {
            if (!recipeFlag(pi)) {
              ctx.ui.notify(
                "No recipe is active. Launch Pi with --recipe <recipe>.",
                "info",
              );
            }
            return;
          }
          await closeAllChildRuns();
          await closeRootMcpRuntime();
          state = null;
          releaseApiBindings?.();
          releaseApiBindings = undefined;
          archivedRuns.clear();
          completions.clear();
          await ctx.waitForIdle();
          // Pi makes this ctx stale once the reload resolves, so nothing may use it after.
          ctx.ui.notify(
            `Reloading recipe ${launchState.resolved.manifest.name}@${launchState.resolved.manifest.version}`,
            "info",
          );
          await ctx.reload();
          return;
        }
        if (action) {
          const usage = ["reload", ...recipeSubcommandNames(pi)].join("|");
          ctx.ui.notify(`Usage: /recipe [${usage}]`, "info");
          return;
        }
        const launchState = safeLoadState(pi, ctx.cwd, ctx);
        if (!launchState) {
          if (!recipeFlag(pi)) {
            ctx.ui.notify(
              "No recipe is active. Launch Pi with --recipe <recipe>.",
              "info",
            );
          }
          return;
        }
        ctx.ui.notify(recipeSummary(launchState, pi.getActiveTools()), "info");
      },
    });

    agentBatches = createAgentBatches({
      controller: localRunController,
      runBatch,
      cwd: () => state?.cwd ?? process.cwd(),
      ...(opts.batchNow ? { now: opts.batchNow } : {}),
      quiet: (label) => {
        quietLabels.add(label);
        return () => quietLabels.delete(label);
      },
    });
    const agentTool = createAgentTool(
      localRunController,
      visibleAgentDefinitions,
      {
        acknowledgeCompletions: (ids) => completions.acknowledge(ids),
        inbox: rootInbox,
        batches: agentBatches,
        callerTools: () =>
          reviewer.builtinTools(pi.getAllTools(), pi.getActiveTools()),
      },
    );
    agentTool.label = "Agent";
    agentTool.renderCall = (params, theme, context) => {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      text.setText(formatAgentCall(params as AgentCallParams, theme));
      return text;
    };
    // A run's line redraws once a second while it runs, with its time, tokens, cost and tool.
    const liveRows = new Map<string, Map<string, () => void>>();
    let liveTicker: NodeJS.Timeout | undefined;
    const tickLiveRows = () => {
      for (const [id, rows] of liveRows) {
        for (const invalidate of rows.values()) invalidate();
        if (childRuns.get(id)?.status !== "running") liveRows.delete(id);
      }
      if (liveRows.size === 0 && liveTicker) {
        clearInterval(liveTicker);
        liveTicker = undefined;
      }
    };
    agentTool.renderResult = (result, options, theme, context) => {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const content = result.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
      const summary = asRecord(result.details)?.agent as
        AgentRunSummary | undefined;
      const live = summary ? childRuns.get(summary.agent_run_id) : undefined;
      const totals =
        !options.expanded && !options.isPartial
          ? waitedTotals(
              context.args as AgentCallParams,
              result.details,
              live && controllerSummary(live),
            )
          : undefined;
      if (totals) {
        const hint = expandHint(context);
        const suffix = hint ? ` ${themeFg(theme, "muted", `(${hint})`)}` : "";
        text.setText(`${totals}${suffix}`);
        return text;
      }
      if (!summary || !live) {
        text.setText(content);
        return text;
      }
      const current = controllerSummary(live);
      const progress =
        current.status === "running"
          ? runProgress(current)
          : runTotals(current);
      const lead = `run ${summary.agent_run_id} (`;
      text.setText(
        content
          .split("\n")
          .map((line) =>
            line.includes(lead)
              ? line.replace(/\[[^\]]*\]$/, `[${progress}]`)
              : line,
          )
          .join("\n"),
      );
      if (current.status === "running") {
        const rows = liveRows.get(summary.agent_run_id) ?? new Map();
        rows.set(context.toolCallId, context.invalidate);
        liveRows.set(summary.agent_run_id, rows);
        if (!liveTicker) {
          liveTicker = setInterval(tickLiveRows, 1000);
          liveTicker.unref?.();
        }
      }
      return text;
    };
    pi.registerTool(agentTool);

    const suggestionPicker = createRecipeSuggestionPicker(pi, env);
    // The footer names the agent's step: the skill it last read.
    const skillsByRecipe = new WeakMap<object, RecipeSkills>();
    const skillProgress = registerSkillProgress(
      pi,
      (ctx) => {
        const resolved = safeLoadState(pi, ctx.cwd)?.resolved;
        if (!resolved) return undefined;
        let skills = skillsByRecipe.get(resolved);
        if (!skills) {
          skills = footerSkills(resolved);
          skillsByRecipe.set(resolved, skills);
        }
        return skills;
      },
      Date.now,
      undefined,
      undefined,
      { running: runningAgents, summary: agentsSummary },
    );
    refreshAgentStep = () => skillProgress.refresh();

    // The prompt last recorded in this session: a new session records it again.

    pi.on("session_start", async (event, ctx) => {
      if (!ensureRecipeFetch()) {
        const warning = managedFetchMissingWarning(env);
        if (warning !== undefined) ctx.ui.notify(warning, "warning");
      }
      sessionCtx = ctx;
      localAgentContext = ctx;
      const launchState = safeLoadState(pi, ctx.cwd, ctx);
      if (!launchState) return;
      startMemory(ctx);
      skillProgress.resume(ctx);
      launchState.configured = false;
      visibleAgentDefinitions.clear();
      for (const [name, definition] of launchState.resolved.subagents) {
        visibleAgentDefinitions.set(name, definition);
      }
      try {
        await prepareRecipePythonEnvironments(ctx, launchState);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failRecipeSession(
          pi,
          `Python environment could not be prepared\n${message}`,
          ctx,
        );
        return;
      }
      try {
        await loadRecipeExtensions(pi, ctx, launchState);
        // A restarted session reuses the loaded extensions and their bindings.
        if (launchState.apiBindings && !releaseApiBindings)
          releaseApiBindings = installApiBindings(
            `Recipe ${launchState.resolved.manifest.name}`,
            launchState.apiBindings,
          );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failRecipeSession(pi, `extension startup failed\n${message}`, ctx);
        return;
      }
      try {
        await configureMcp(pi, launchState, ctx);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sessionConfigurationError = message;
        pi.setActiveTools([]);
        reportSessionFailure(`Recipe MCP failed to configure: ${message}`, ctx);
        return;
      }
      try {
        await configureSession(pi, ctx, launchState);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A recipe's declared model is part of its behavior contract. Continuing
        // with Pi's previously active model can produce plausible but invalid
        // results, so stop the session instead of silently falling back.
        failRecipeSession(pi, message, ctx);
        return;
      }
      // Restore run snapshots persisted by a previous Pi process so run ids
      // referenced in a resumed conversation stay resolvable (read-only).
      try {
        const restored = await rehydrateChildRuns(launchState.cwd);
        if (restored > 0) {
          ctx.ui.notify(
            `Agents: rehydrated ${restored} previous run(s) (read-only)`,
            "info",
          );
        }
      } catch {
        // rehydration is best-effort
      }
      ctx.ui.notify(
        `Recipe: ${launchState.resolved.manifest.name}@${launchState.resolved.manifest.version} (${basename(launchState.resolved.recipeDir)})`,
        "info",
      );
      suggestionPicker.sessionStarted(
        event,
        ctx,
        launchState.resolved.promptPaths,
        launchState.resolved.name,
      );
    });

    pi.on("session_shutdown", async () => {
      suggestionPicker.cancel();
      await closeAllChildRuns();
      await closeRootMcpRuntime();
      clearMcpCatalogPreload(env);
      await stopMcpDaemon(env);
      restorePythonActivation();
      releaseApiBindings?.();
      releaseApiBindings = undefined;
      if (originalRecipeDirEnv === undefined) {
        delete env.PI_RECIPE_DIR;
      } else {
        env.PI_RECIPE_DIR = originalRecipeDirEnv;
      }
      if (originalAgentNameEnv === undefined) {
        delete env.PI_AGENT_NAME;
      } else {
        env.PI_AGENT_NAME = originalAgentNameEnv;
      }
    });

    pi.on("agent_start", (_event, ctx) => {
      if (!sessionConfigurationError) return;
      // setModel(false) leaves Pi's previously active model selected. Abort as
      // soon as the agent loop starts so that model can never receive a recipe
      // prompt after recipe configuration failed.
      ctx.abort();
    });

    pi.on("resources_discover", (event) => {
      const launchState = safeLoadState(pi, event.cwd);
      if (!launchState) return {};
      return {
        skillPaths: [...launchState.resolved.skillPaths],
        promptPaths: [...launchState.resolved.promptPaths],
      };
    });

    // In recipe mode the agent is offered exactly the Recipe's skills. Pi's
    // own discovery (installed packages, user and project skill folders,
    // `--skill`) still fills its resource loader, which an extension cannot
    // replace, so the prompt and `/skill:` commands are rebuilt from the
    // Recipe's resolved skills instead.
    const recipeSkills = (launchState: RecipeLaunchState) =>
      loadRecipeSkills(launchState.resolved.recipeDir, launchState.cwd, [
        ...launchState.resolved.skillPaths,
        ...launchState.documentSkillPaths,
        ...reviewer.agentToolSkills(launchState.resolved.subagents.size > 0),
      ]);

    pi.on("input", (event, ctx) => {
      if (!event.text.startsWith("/skill:")) return { action: "continue" };
      const launchState = safeLoadState(pi, ctx.cwd, ctx);
      if (!launchState) return { action: "continue" };
      const command = resolveRecipeSkillCommand(
        event.text,
        recipeSkills(launchState),
      );
      if (!command) return { action: "continue" };
      if (command.kind === "expanded") {
        return {
          action: "transform",
          text: command.text,
          ...(event.images ? { images: event.images } : {}),
        };
      }
      ctx.ui.notify(
        `Skill '${command.name}' is not one of this Recipe's skills.`,
        "error",
      );
      return { action: "handled" };
    });

    // Pi's codemode extension writes its section after this extension's
    // before_agent_start, so servers kept behind tools are hidden per request.
    pi.on("context_with_system", (event, ctx) => {
      const launchState = safeLoadState(pi, ctx.cwd, ctx);
      if (!launchState) return undefined;
      const messages = hideServersBehindToolsInMessages(
        event.messages as Parameters<
          typeof hideServersBehindToolsInMessages
        >[0],
        launchState.piBehindServers,
      );
      return messages === event.messages
        ? undefined
        : { messages: messages as typeof event.messages };
    });

    pi.on("before_agent_start", async (event, ctx) => {
      const launchState = safeLoadState(pi, ctx.cwd, ctx);
      if (!launchState) return {};
      try {
        await waitForPiMcpServers(pi, launchState.piRequiredMcpServerIds, env);
        launchState.piRequiredMcpServerIds = [];
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failRecipeSession(pi, `MCP failed to configure: ${message}`, ctx);
        return {};
      }
      offerOnlyRecipeSkills(event, recipeSkills(launchState));
      applyRecipeSystemPrompt(event, launchState);
      contextManagement.start(event, ctx);
      return {};
    });

    // After the host's own handlers, so theirs run first.
    contextManagement.install(pi, safeLoadState);
  };
}

export default createRecipesExtension();
