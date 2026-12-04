import {
  defineTool,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import {
  combinedUsage,
  usageParts,
  OUTPUT_PREVIEW_CHARS,
  renderCompletionNotice,
  type ChildCompletionEnvelope,
  type UsagePricing,
} from "./child/agent-completions.js";
import {
  renderAgentMessages,
  type AgentInbox,
  type AgentRunMessage,
  type ReportedUsage,
} from "./child/messages.js";
import type { AgentBatchSummary, AgentBatches } from "./batch/agent-batches.js";
import type { AgentArguments } from "./agent-tool/arguments.js";
import { AGENT_ARGUMENTS } from "./agent-tool/arguments.generated.js";
import { elapsed } from "./skill-progress.js";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { RecipeAgentModelConfig } from "./recipe/model.js";
import {
  allowedRunModels,
  checkRunModel,
  asksForRunModel,
  notStartedOnRunModel,
  runModelUnsupported,
  startedOnRunModel,
  type RecipeRunModel,
} from "./recipe/run-model.js";

/** Portable lifecycle contract for Recipe agent runs. */
export type AgentRunStatus =
  "running" | "completed" | "failed" | "interrupted" | "closed";

export interface AgentNestedToolSummary {
  toolName: string;
  verb: string;
  detail: string;
  toolInput?: Record<string, unknown>;
}

/** A run's model usage so far: output tokens and cost in USD. */
export interface AgentRunUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  pricing?: UsagePricing;
}

export interface AgentRunSummary {
  agent_run_id: string;
  invocation_name: string;
  agent_name: string;
  label: string;
  prompt: string;
  status: AgentRunStatus;
  /** A running run still waiting for a slot under the session's subagent limit. */
  queued?: boolean;
  started_at: number;
  completed_at?: number;
  last_activity_at: number;
  current_tool?: string;
  /** Why it cannot carry on, while it waits for a reply (`send_message` blocked). */
  blocked?: string;
  /** Why its work failed, as it reported (`send_message` failed): a batch records the row failed. */
  reported_failure?: string;
  /** The run's latest `send_message` status note. */
  status_text?: string;
  /** When the latest status note arrived, in epoch ms. */
  status_at?: number;
  /** The latest total it reported for work it ran elsewhere, apart from `usage`. */
  reported_usage?: ReportedUsage;
  /** What the running tool is doing, or the last one did, for display: a bash call's command; the tool's name otherwise. */
  current_activity?: string;
  /** When the tool in `current_activity` started, in epoch ms. */
  activity_at?: number;
  nested_tools?: AgentNestedToolSummary[];
  output_preview?: string;
  output?: string;
  error?: string;
  usage?: AgentRunUsage;
  /** The folder the run works in, when it is not its parent's working directory. */
  cwd?: string;
  /** The `<provider>/<model_id>` the run was started on, when its caller chose one other than its agent's `ai.model`. */
  model?: string;
  /** The thinking level the run was started with, when its caller chose one. */
  thinking_level?: ThinkingLevel;
}

const ACTIVITY_CHARS = 40;

/**
 * What a running tool is doing, for a run's progress line: a `bash` call's
 * command, its first line without a leading `cd … &&` or `set -e;`, cut to
 * about 40 characters; any other tool's name.
 */
export function toolActivity(name: string, args: unknown): string {
  const command =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as Record<string, unknown>).command
      : undefined;
  if (name !== "bash" || typeof command !== "string") return name;
  let line = command.trim().split("\n")[0]!.trim();
  for (;;) {
    const next = line
      .replace(/^set -e\s*;\s*/, "")
      .replace(/^cd\s+[^;&|]*?\s*(?:&&|;)\s*/, "")
      .trim();
    if (next === line) break;
    line = next;
  }
  if (!line) return name;
  return line.length > ACTIVITY_CHARS
    ? `${line.slice(0, ACTIVITY_CHARS - 1).trimEnd()}…`
    : line;
}

/**
 * A run's progress in one line: `↓ 2.3k tokens · $0.09 · 00:40 · edit`, its
 * output tokens, cost, its time on the footer's clock and, while it runs, its
 * latest status note and the command or tool it is in.
 */
const STATUS_LINE_CHARS = 60;

/** A status note's first line, cut to fit a progress line. */
function statusLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > STATUS_LINE_CHARS
    ? `${line.slice(0, STATUS_LINE_CHARS - 1)}…`
    : line;
}

/** A run's line in the agents widget: `▸ explorer (a) · ↑1k ↓200 · $0.010 · 00:12 · sleep 3`. */
export function agentLine(run: AgentRunSummary): string {
  const label =
    run.label && run.label !== run.agent_name ? ` (${run.label})` : "";
  return `▸ ${run.agent_name}${label} · ${runProgress(run)}`;
}

/**
 * What a running run is at: its latest status note while no command started
 * after it, else the command or tool it is in.
 */
function latestActivity(run: AgentRunSummary): string | undefined {
  if (run.blocked !== undefined) return `blocked: ${run.blocked}`;
  const activity = run.current_activity ?? run.current_tool;
  const status = run.status_text?.trim() && statusLine(run.status_text);
  if (status && (!activity || (run.status_at ?? 0) >= (run.activity_at ?? 0)))
    return status;
  return activity ?? (status || undefined);
}

/** A run's own usage plus what it reported for work it ran elsewhere. */
function totalUsage(run: AgentRunSummary) {
  return combinedUsage(run.usage, run.reported_usage);
}

export function runProgress(run: AgentRunSummary, now = Date.now()): string {
  if (run.queued) return "queued";
  const parts = usageParts(totalUsage(run));
  parts.push(elapsed((run.completed_at ?? now) - run.started_at));
  const latest = run.status === "running" ? latestActivity(run) : undefined;
  if (latest) parts.push(latest);
  return parts.join(" · ");
}

/** `completed · 08:40 · ↑9.2k ↓745 · $0.012`: a settled run's status, time and usage. */
export function runTotals(run: AgentRunSummary): string {
  return [
    run.status,
    ...(run.reported_failure !== undefined
      ? [`reported failed: ${run.reported_failure}`]
      : []),
    ...(run.completed_at !== undefined
      ? [elapsed(run.completed_at - run.started_at)]
      : []),
    ...usageParts(totalUsage(run)),
  ].join(" · ");
}

/**
 * Deepest delegated run. The root session is depth 0, its children depth 1,
 * their children depth 2. A session at this depth never receives the `agent`
 * tool, which also bounds recursive subagent references (a -> b -> a).
 */
export const MAX_AGENT_RUN_DEPTH = 2;

/** Pi custom-entry type carrying one child run event. */
export const AGENT_RUN_EVENT_ENTRY_TYPE = "agent_run_event";

/** One canonical Pi event attributed to the child run that emitted it. */
export interface AgentRunEvent {
  type: typeof AGENT_RUN_EVENT_ENTRY_TYPE;
  agent_run_id: string;
  parent_agent_run_id: string | null;
  agent_name: string;
  invocation_name: string;
  depth: number;
  /** The `<provider>/<model_id>` the run was started on, when its caller chose one other than its agent's `ai.model`. */
  model?: string;
  /** The thinking level the run was started with, when its caller chose one. */
  thinking_level?: ThinkingLevel;
  event: AgentSessionEvent;
}

/**
 * Pi events that stream a message or tool call in progress. Each one repeats
 * everything streamed so far (a long bash repeats its whole output on every
 * update), and the matching `message_end` or `tool_execution_end` carries the
 * final result, so observers see them live but the session does not keep them.
 */
const STREAMING_EVENT_TYPES: ReadonlySet<string> = new Set([
  "message_update",
  "tool_execution_update",
]);

/** Whether a child run event is kept as a session entry, not only observed live. */
export function persistsAgentRunEvent(envelope: AgentRunEvent): boolean {
  return !STREAMING_EVENT_TYPES.has(
    (envelope.event as { type?: string }).type ?? "",
  );
}

/** Host observer for child run events. Observers never own run lifecycle. */
export type AgentRunEventObserver = (
  event: AgentRunEvent,
) => void | Promise<void>;

/** Notify a host observer without allowing it to interrupt the child run. */
export function notifyAgentRunEvent(
  observer: AgentRunEventObserver | undefined,
  event: AgentRunEvent,
): void {
  if (!observer) return;
  try {
    void Promise.resolve(observer(event)).catch(() => {});
  } catch {
    // Observation is detached from execution. A host hook must not turn a
    // successful child event into a failed delegated run.
  }
}

export interface AgentRunController {
  /**
   * True when `start` runs a child on the `model` and `thinkingLevel` it is
   * given and records them in the run's summary. The `agent` tool refuses a
   * `start` or `batch` call that asks for either without it, before `start`
   * is called, so no run begins on the agent's own model. The default
   * in-process controller and the Pi extension's declare it.
   */
  readonly supportsRunModel?: boolean;
  list(): AgentRunSummary[];
  get(id: string): AgentRunSummary | null;
  start(input: {
    name: string;
    prompt: string;
    label?: string;
    /** The folder the run works in, relative to the parent's working directory; checked before the run starts. */
    cwd?: string;
    /**
     * `<provider>/<model_id>` to run on instead of the agent's `ai.model`: its
     * `ai.model` or one of its `ai.allowed_models`, else `start` throws.
     */
    model?: string;
    /** Overrides the agent's `ai.thinking_level` for this run. */
    thinkingLevel?: ThinkingLevel;
    onUpdate?: (summary: AgentRunSummary) => void | Promise<void>;
    /**
     * Asked when the run gets its session slot: true starts it. Otherwise it gives the
     * slot back, stays queued, and asks again once the promise resolves.
     */
    admit?: () => true | Promise<void>;
  }): Promise<AgentRunSummary>;
  /** Resolves once the run settles, or with `orBlocked`, also while it is blocked. */
  wait(
    id: string,
    signal?: AbortSignal,
    options?: { orBlocked?: boolean },
  ): Promise<AgentRunSummary>;
  message(id: string, message: string): Promise<AgentRunSummary>;
  interrupt(id: string): Promise<AgentRunSummary>;
  close(id: string): Promise<AgentRunSummary>;
  /**
   * Drop a closed run, its prompt and output with it, for a caller that will
   * not read it again: a batch running thousands of lines through one
   * controller. A run still open is kept.
   */
  forget?(id: string): void;
  /** Release every run and resource owned by this session's controller. */
  shutdown(): Promise<void>;
}

type AgentToolInput = AgentArguments;

function terminal(run: AgentRunSummary): boolean {
  return run.status !== "running";
}

/** ` on openai/gpt-6.2-astra (thinking high)`: what a run's caller chose for it, or nothing. */
export function runModelText(run: {
  model?: string;
  thinking_level?: string;
}): string {
  const model = run.model ? ` on ${run.model}` : "";
  const thinking = run.thinking_level
    ? ` (thinking ${run.thinking_level})`
    : "";
  return `${model}${thinking}`;
}

/** The run id leads; the agent and label only describe it. */
function runLine(run: AgentRunSummary): string {
  const cwd = `${run.cwd ? ` in ${run.cwd}` : ""}${runModelText(run)}`;
  const state = terminal(run)
    ? runTotals(run)
    : `${run.status}${run.usage || run.blocked !== undefined ? ` · ${runProgress(run)}` : ""}`;
  return `run ${run.agent_run_id} (${run.agent_name}: ${run.label})${cwd} [${state}]`;
}

function statusBlock(run: AgentRunSummary): string {
  if (!terminal(run)) return runLine(run);
  const output =
    run.output?.trim() ||
    (run.error ? `Agent failed: ${run.error}` : `Agent ${run.status}.`);
  return `${runLine(run)}\n${output}`;
}

function subtask(run: AgentRunSummary) {
  const nestedTools = [...(run.nested_tools ?? [])];
  if (
    run.current_tool &&
    !nestedTools.some((tool) => tool.toolName === run.current_tool)
  ) {
    nestedTools.push({
      toolName: run.current_tool,
      verb: run.current_tool,
      detail: "",
    });
  }
  return {
    agentName: run.invocation_name,
    label: run.label,
    task: run.prompt,
    nestedTools,
    transcript: run.output_preview
      ? [{ type: "assistant" as const, text: run.output_preview }]
      : [],
    status: terminal(run) ? ("completed" as const) : ("running" as const),
    finishReason:
      run.status === "completed" ? "stop" : (run.error ?? run.status),
    startedAt: run.started_at,
    completedAt: run.completed_at,
  };
}

function result(run: AgentRunSummary, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: { agent: run, subtasks: [subtask(run)] },
  };
}

function errorResult(text: string, controller: AgentRunController) {
  return {
    content: [{ type: "text" as const, text }],
    details: { agents: controller.list() },
    isError: true,
  };
}

function unknownRun(id: string, controller: AgentRunController) {
  return errorResult(
    `Unknown agent run ${id}: use the run id \`start\` returned.`,
    controller,
  );
}

/** `↑12k ↓3k · $0.120`: a batch's usage so far, or nothing before any. */
function batchUsage(batch: AgentBatchSummary): string[] {
  const usage = batch.usage;
  if (!usage || usage.input_tokens + usage.output_tokens === 0) return [];
  return usageParts(usage);
}

/** `2 succeeded · 0 failed · 0 already done · ↑12k ↓3k · $0.120 · results: <path>`: an ended batch for its call's row. */
export function batchTotals(batch: AgentBatchSummary): string {
  return [
    ...batchState(batch),
    ...batchUsage(batch),
    `results: ${batch.results_path}`,
  ].join(" · ");
}

/** `batch batch-1a2b (explorer on openai/gpt-6.2-astra) [6 rows · 3 done · 2 running · 1 queued · ↑12k ↓3k · $0.120] results: <path>`, or its outcome once it ends. */
function batchLine(batch: AgentBatchSummary): string {
  return `batch ${batch.batch_id} (${batch.agent}${runModelText(batch)}) [${[`${batch.rows} rows`, ...batchState(batch), ...batchUsage(batch)].join(" · ")}] results: ${batch.results_path}`;
}

/** What a paused batch's line ends with: how to resume it. */
function resumeHint(batch: AgentBatchSummary): string {
  return batch.paused === undefined
    ? ""
    : "\nIts rows kept failing fast, so it started no more: fix the cause, then start the same batch again to resume it.";
}

function batchState(batch: AgentBatchSummary): string[] {
  if (batch.error) return [`failed: ${batch.error}`];
  const paused = [
    ...(batch.paused === undefined ? [] : [`paused: ${batch.paused}`]),
    ...(batch.blocked ?? []).map(
      (row) => `row ${row.custom_id} blocked: ${row.reason}`,
    ),
  ];
  return batch.outcome
    ? [
        ...paused,
        `${batch.outcome.completed} succeeded · ${batch.outcome.failed} failed · ${batch.outcome.already_completed} already done${batch.outcome.not_started ? ` · ${batch.outcome.not_started} not started` : ""}`,
      ]
    : [
        ...paused,
        ...(batch.done ? [`${batch.done} done`] : []),
        `${batch.running} running · ${batch.queued} queued`,
      ];
}

/**
 * An `agent` call that waited, once what it waited on has ended: its one
 * totals line, from `current` when the host has the run's latest summary.
 * Otherwise none.
 */
export function waitedTotals(
  args: { action?: string; wait?: boolean } | undefined,
  details: unknown,
  current?: AgentRunSummary,
): string | undefined {
  if (args?.action !== "wait" && args?.wait !== true) return undefined;
  const { batch, agent } = (details ?? {}) as {
    batch?: AgentBatchSummary;
    agent?: AgentRunSummary;
  };
  if (batch)
    return batch.outcome || batch.error ? batchTotals(batch) : undefined;
  const run = current ?? agent;
  return run && terminal(run) ? runTotals(run) : undefined;
}

const WHILE_YOU_WAITED =
  "Messages while you waited, in the order they were sent:";

/** A wait's result for messages that ended it before what it waited on. */
function stillRunning(messages: AgentRunMessage[], line: string): string {
  return [
    ...(messages.length > 0
      ? [WHILE_YOU_WAITED, renderAgentMessages(messages), ""]
      : ["A message arrived while you waited; it follows this result.", ""]),
    `${line} is still running; wait again to keep waiting.`,
  ].join("\n");
}

/** Resolves when `signal` aborts, at once when it already has; never without one. */
function untilAborted(signal: AbortSignal | undefined): Promise<undefined> {
  return new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) resolve(undefined);
    else
      signal.addEventListener("abort", () => resolve(undefined), {
        once: true,
      });
  });
}

function batchResult(batch: AgentBatchSummary, text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: { batch },
  };
}

const UNKNOWN_RUN = /unknown agent run|agent run not found/i;

/** A role's `ai` block, when the host passed its definition. */
function modelConfigOf(
  agents: ReadonlyMap<string, unknown>,
  name: string,
): RecipeAgentModelConfig | undefined {
  const definition = agents.get(name);
  return definition && typeof definition === "object"
    ? (definition as { modelConfig?: RecipeAgentModelConfig }).modelConfig
    : undefined;
}

/** The model and thinking level a call asks a run of `name` to start on, refused unless its agent allows the model. */
function requestedRunModel(
  agents: ReadonlyMap<string, unknown>,
  name: string,
  params: AgentToolInput,
): RecipeRunModel {
  return checkRunModel(name, modelConfigOf(agents, name), {
    ...(params.model !== undefined ? { model: params.model } : {}),
    ...(params.thinking_level !== undefined
      ? { thinkingLevel: params.thinking_level }
      : {}),
  });
}

/** `reviewer: anthropic/claude-x (default), openai/gpt-y`: the roles a caller may start on another model. */
function allowedModelsText(agents: ReadonlyMap<string, unknown>): string[] {
  return [...agents.keys()].flatMap((name) => {
    const [first, ...others] = allowedRunModels(modelConfigOf(agents, name));
    return others.length > 0
      ? [`${name}: ${first} (default), ${others.join(", ")}`]
      : [];
  });
}

export function createAgentTool(
  controller: AgentRunController,
  agents: ReadonlyMap<string, unknown>,
  opts: {
    acknowledgeCompletions?(ids: readonly string[]): void;
    /** This agent's messages: one arriving ends a wait in progress. */
    inbox?: AgentInbox;
    /** Batches of runs, where the host offers them. */
    batches?: AgentBatches;
  } = {},
): ToolDefinition {
  const closedRunIds = new Set<string>();
  const acknowledge = (run: AgentRunSummary) => {
    if (terminal(run)) opts.acknowledgeCompletions?.([run.agent_run_id]);
  };
  return defineTool({
    name: "agent",
    label: "Agent",
    description: [
      "Start or manage child agents.",
      "Omit action to start one child with name and prompt; it returns a run id at once. Its result reaches you when it finishes: carry on or end your turn.",
      "For a short check whose answer you need now, pass wait: true to get the result in the same call, or use wait with the run id.",
      `Available agent roles: ${[...agents.keys()].join(", ")}. Pass a role as name; use label to distinguish concurrent runs.`,
      ...(allowedModelsText(agents).length > 0
        ? [
            `With start or batch, model starts a role on another model it allows, and thinking_level sets its thinking level: ${allowedModelsText(agents).join("; ")}.`,
          ]
        : []),
      "Use status, message, interrupt, or close with the run id `start` returned.",
      "Message steers a running child at the next message boundary; on a settled child it resumes the same session.",
      ...(opts.batches
        ? [
            "Batch runs one child per row with name and input, each labelled by its custom_id, a row's cwd overriding the call's; with wait: true it returns the batch's outcome in the same call, else wait, status or close take the batch id it returns.",
          ]
        : []),
    ].join(" "),
    parameters: AGENT_ARGUMENTS as unknown as TSchema,
    async execute(_callId, rawParams, signal, onUpdate) {
      const params = rawParams as AgentToolInput;
      try {
        if (!params.action || params.action === "start") {
          if (!params.name || !params.prompt) {
            return errorResult(
              "Starting an agent requires name and prompt.",
              controller,
            );
          }
          if (!agents.has(params.name)) {
            return errorResult(
              `Unknown agent "${params.name}". Available: ${[...agents.keys()].join(", ")}`,
              controller,
            );
          }
          const runModel = requestedRunModel(agents, params.name, params);
          // Refused before `start`: a controller that cannot choose the model would already be running on another.
          if (asksForRunModel(runModel) && !controller.supportsRunModel) {
            return errorResult(runModelUnsupported(), controller);
          }
          const run = await controller.start({
            name: params.name,
            prompt: params.prompt,
            label: params.label,
            ...(params.cwd ? { cwd: params.cwd } : {}),
            ...runModel,
            // A waiting call shows only its header; the agents widget shows the run's progress.
            ...(params.wait
              ? {}
              : {
                  onUpdate(update: AgentRunSummary) {
                    return onUpdate?.({
                      content: [{ type: "text" as const, text: "" }],
                      details: { subtasks: [subtask(update)] },
                    });
                  },
                }),
          });
          // Defence in depth: a controller that declares the capability but started the run on another model.
          if (!startedOnRunModel(run, runModel)) {
            await controller.close(run.agent_run_id).catch(() => {});
            return errorResult(
              notStartedOnRunModel(run.agent_run_id),
              controller,
            );
          }
          if (params.wait) return await waitFor(run, signal);
          return result(run, `Started ${runLine(run)}`);
        }

        if (params.action === "batch") {
          if (!opts.batches) {
            return errorResult("This session runs no batches.", controller);
          }
          if (!params.name || params.input === undefined) {
            return errorResult("A batch requires name and input.", controller);
          }
          if (!agents.has(params.name)) {
            return errorResult(
              `Unknown agent "${params.name}". Available: ${[...agents.keys()].join(", ")}`,
              controller,
            );
          }
          const runModel = requestedRunModel(agents, params.name, params);
          const batch = opts.batches.start({
            name: params.name,
            input: params.input,
            ...runModel,
            ...(params.concurrency !== undefined
              ? { concurrency: params.concurrency }
              : {}),
            ...(params.directory ? { directory: params.directory } : {}),
            ...(params.cwd ? { cwd: params.cwd } : {}),
            ...(params.pause_after_failures !== undefined
              ? { pause_after_failures: params.pause_after_failures }
              : {}),
            ...(params.fast_failure_seconds !== undefined
              ? { fast_failure_seconds: params.fast_failure_seconds }
              : {}),
          });
          if (params.wait) return await waitForBatch(batch.batch_id, signal);
          return batchResult(batch, `Started ${batchLine(batch)}`);
        }
        if (params.id && opts.batches?.has(params.id)) {
          if (params.action === "wait") {
            return await waitForBatch(params.id, signal);
          }
          if (params.action === "message") {
            if (!params.message)
              return errorResult("message requires message", controller);
            const reached = await opts.batches.messageBlocked(
              params.id,
              params.message,
            );
            const batch = opts.batches.summary(params.id);
            if (reached.length === 0)
              return errorResult(
                `No row of ${batchLine(batch)} is blocked; message a row by its run id.`,
                controller,
              );
            return batchResult(
              batch,
              `Sent to the blocked rows ${reached.join(", ")} of ${batchLine(batch)}`,
            );
          }
          if (params.action === "close" && params.stop) {
            const batch = await opts.batches.stopNow(
              params.id,
              (params.grace_seconds ?? 60) * 1000,
            );
            return batchResult(batch, `Stopped ${batchLine(batch)}`);
          }
          if (params.action === "close") {
            const batch = opts.batches.stop(params.id);
            return batchResult(
              batch,
              `Stopping ${batchLine(batch)}: no new row starts, and the rows running finish.`,
            );
          }
          const batch = opts.batches.summary(params.id);
          return batchResult(batch, `${batchLine(batch)}${resumeHint(batch)}`);
        }

        if (params.action === "status" && !params.id) {
          const runs = controller.list();
          runs.forEach(acknowledge);
          return {
            content: [
              {
                type: "text" as const,
                text: runs.length
                  ? runs.map(statusBlock).join("\n\n")
                  : "No agent runs.",
              },
            ],
            details: { agents: runs, subtasks: runs.map(subtask) },
          };
        }
        if (!params.id)
          return errorResult(`${params.action} requires id`, controller);
        if (closedRunIds.has(params.id)) {
          return errorResult(
            `Agent run already closed: ${params.id}`,
            controller,
          );
        }

        if (params.action === "status") {
          const run = controller.get(params.id);
          if (!run) return unknownRun(params.id, controller);
          acknowledge(run);
          return result(run, statusBlock(run));
        }
        if (params.action === "wait") {
          return await waitFor(params.id, signal);
        }
        if (params.action === "message") {
          if (!params.message)
            return errorResult("message requires message", controller);
          const run = await controller.message(params.id, params.message);
          return result(run, `Sent message to ${runLine(run)}`);
        }
        if (params.action === "interrupt") {
          const run = await controller.interrupt(params.id);
          if (run.status !== "interrupted") {
            return result(
              run,
              `No interrupt sent: ${runLine(run)} is already ${run.status}.`,
            );
          }
          return result(run, `Interrupted ${runLine(run)}`);
        }
        const run = await controller.close(params.id);
        closedRunIds.add(params.id);
        opts.acknowledgeCompletions?.([params.id]);
        return result(run, `Closed ${runLine(run)}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          params.id &&
          UNKNOWN_RUN.test(message) &&
          !controller.get(params.id)
        ) {
          return unknownRun(params.id, controller);
        }
        return errorResult(
          `Agent ${params.action ?? "start"} failed: ${message}`,
          controller,
        );
      }
    },
  });

  /**
   * Wait for `settle`, which ends when its signal aborts, unless a message
   * arrives first and `onMessage` answers with it. Either way the wait ends
   * with what the inbox held, in send order.
   */
  async function waitOrMessage<T, R>(
    settle: (stop: AbortSignal | undefined) => Promise<T>,
    signal: AbortSignal | undefined,
    onMessage: (messages: AgentRunMessage[]) => R | undefined,
    // Whether what it waited on settled as a failure: its messages then stay in the inbox.
    failed: (value: T) => boolean = () => false,
  ): Promise<{ reply: R } | { value: T; held: AgentRunMessage[] }> {
    const inbox = opts.inbox;
    // Without an inbox nothing else ends the wait, so `settle` gets the caller's signal as it is.
    if (!inbox) return { value: await settle(signal), held: [] };
    const listening = new AbortController();
    const stopListening = () => listening.abort();
    signal?.addEventListener("abort", stopListening, { once: true });
    // A listener added to an aborted signal never fires.
    if (signal?.aborted) listening.abort();
    const wait = inbox.waitStarted(listening.signal);
    const arrived = wait.arrived.then(() => ({ arrived: true as const }));
    const settled = settle(listening.signal);
    try {
      const first = await Promise.race([
        settled.then((value) => ({ value })),
        arrived,
      ]);
      if ("value" in first && failed(first.value)) {
        await wait.end({ keep: true });
        return { value: first.value, held: [] };
      }
      const held = await wait.end();
      if ("value" in first) return { value: first.value, held };
      const reply = signal?.aborted ? undefined : onMessage(held);
      if (reply === undefined) return { value: await settled, held };
      return { reply };
    } finally {
      signal?.removeEventListener("abort", stopListening);
      listening.abort();
    }
  }

  /** The follow-ups held during a wait, in send order, to end its result with. */
  function heldMessages(held: readonly AgentRunMessage[]): string {
    return held.length
      ? `\n\n${WHILE_YOU_WAITED}\n${renderAgentMessages(held)}`
      : "";
  }

  /** Block until the batch ends, or a message arrives; an abort stops the wait, never the batch. */
  async function waitForBatch(id: string, signal: AbortSignal | undefined) {
    const batches = opts.batches!;
    const end = await waitOrMessage(
      (stop) =>
        Promise.race([
          batches.settled(id),
          untilAborted(stop),
          batches
            .untilBlocked(id, stop)
            .then(() =>
              batches.summary(id).blocked ? ("blocked" as const) : undefined,
            ),
        ]),
      signal,
      (messages) => {
        const batch = batches.summary(id);
        return batchResult(batch, stillRunning(messages, batchLine(batch)));
      },
    );
    if ("reply" in end) return end.reply;
    if (end.value === "blocked") {
      const batch = batches.summary(id);
      return batchResult(
        batch,
        `${batchLine(batch)}\nIt starts no new row while one is blocked: message the batch id to answer every blocked row, or a row's run id to answer it alone.${heldMessages(end.held)}`,
      );
    }
    if (end.value)
      return batchResult(
        end.value,
        `${batchLine(end.value)}${resumeHint(end.value)}${heldMessages(end.held)}`,
      );
    const batch = batches.summary(id);
    return batchResult(
      batch,
      `Stopped waiting: ${batchLine(batch)} keeps running.${heldMessages(end.held)}`,
    );
  }

  /**
   * Block until the run settles. An abort stops the wait, never the run: it
   * keeps working and its result is pushed when it finishes.
   */
  async function waitFor(
    target: string | AgentRunSummary,
    signal: AbortSignal | undefined,
  ) {
    const id = typeof target === "string" ? target : target.agent_run_id;
    const current = () =>
      controller.get(id) ?? (typeof target === "string" ? null : target);
    // A message ends the wait whichever run it is on: Pi would steer it only
    // after this call returns, and the run may take far longer.
    const end = await waitOrMessage(
      (stop) =>
        controller.wait(id, stop, { orBlocked: true }).then(
          (summary) => ({ summary }),
          (error: unknown) => ({ error }),
        ),
      signal,
      (messages) => {
        const run = current();
        return run
          ? result(run, stillRunning(messages, runLine(run)))
          : undefined;
      },
      // The wait fails (it throws below), so what it took stays for the next one.
      (outcome) => "error" in outcome && (!signal?.aborted || !current()),
    );
    if ("reply" in end) return end.reply;
    let run: AgentRunSummary;
    if ("error" in end.value) {
      const fallback = current();
      if (!signal?.aborted || !fallback) throw end.value.error;
      run = fallback;
    } else {
      run = end.value.summary;
    }
    if (!terminal(run) && run.blocked !== undefined) {
      return result(
        run,
        `${runLine(run)} is blocked: ${run.blocked}\nIt waits for your reply: message it to carry on, or close it.${heldMessages(end.held)}`,
      );
    }
    if (!terminal(run)) {
      return result(
        run,
        `Stopped waiting: ${runLine(run)} keeps working; its result reaches you when it finishes.${heldMessages(end.held)}`,
      );
    }
    acknowledge(run);
    return result(run, `${statusBlock(run)}${heldMessages(end.held)}`);
  }
}

/**
 * The runs a delegated session starts, settled before its result is read.
 * A session's turn can end while runs it started in the background are still
 * working; `run` prompts it, waits for those runs, then prompts it again with
 * the results it has not read, until nothing is outstanding. Each prompt has
 * fully settled before the next, so nothing is queued during turn teardown.
 *
 * Pass `agentToolOptions` when creating the session, so results it reads
 * through the `agent` tool (wait, a terminal status) are not handed to it
 * again.
 */
export interface DelegatedRuns {
  readonly agentToolOptions: {
    acknowledgeCompletions(ids: readonly string[]): void;
    inbox?: AgentInbox;
  };
  /**
   * `send` prompts the session once; returning `false` ends the loop (a turn
   * that failed). A rejection ends it too, and interrupts the session's runs.
   */
  run(
    session: { agentRuns?: AgentRunController },
    prompt: string,
    send: (input: string) => Promise<boolean | void>,
  ): Promise<void>;
  /** End the loop and interrupt every run the session started. */
  interrupt(session: { agentRuns?: AgentRunController }): Promise<void>;
}

/**
 * `inbox` is the session's messages: one arriving while the session waits
 * between turns for its runs prompts it with the message.
 */
export function createDelegatedRuns(inbox?: AgentInbox): DelegatedRuns {
  // A run resumed with `message` keeps its id, and its next result is new: a
  // result is keyed by run and by when the run last did anything, which every
  // controller reports and new work always moves.
  const completion = (run: AgentRunSummary) =>
    `${run.agent_run_id}@${run.last_activity_at}@${run.completed_at ?? ""}`;
  const seen = new Set<string>();
  let runs: AgentRunController | undefined;
  let stopped = false;
  const own = () => runs?.list() ?? [];
  const interruptOwn = async () => {
    await Promise.all(
      own()
        .filter((run) => run.status === "running")
        .map((run) => runs!.interrupt(run.agent_run_id).catch(() => {})),
    );
  };
  return {
    agentToolOptions: {
      acknowledgeCompletions(ids) {
        for (const id of ids) {
          const run = runs?.get(id);
          if (run) seen.add(completion(run));
        }
      },
      ...(inbox ? { inbox } : {}),
    },
    async run(session, prompt, send) {
      runs = session.agentRuns;
      stopped = false;
      let next: string | null = prompt;
      let settled = false;
      try {
        while (next !== null) {
          // What arrived since the last turn opens this one, after what it was given.
          const opening = (await inbox?.turnStarted()) ?? [];
          const input = [
            next,
            ...(opening.length > 0 ? [renderAgentMessages(opening)] : []),
          ]
            .filter((part) => part.length > 0)
            .join("\n\n");
          next = null;
          if (stopped) {
            await inbox?.turnEnded(opening);
            return;
          }
          const sent = await send(input);
          // Messages it was handed and did not read come back, ahead of what is held.
          const held = (await inbox?.turnEnded()) ?? [];
          if (sent === false || stopped) return;
          if (held.length > 0) {
            next = "";
            continue;
          }
          let running = own().filter((run) => run.status === "running");
          while (running.length > 0) {
            const listening = new AbortController();
            const settledAll = Promise.all(
              running.map((run) =>
                runs!
                  .wait(run.agent_run_id, listening.signal)
                  .catch(() => undefined),
              ),
            ).then(() => undefined);
            const wait = inbox?.waitStarted(listening.signal);
            await Promise.race([settledAll, ...(wait ? [wait.arrived] : [])]);
            listening.abort();
            const received = (await wait?.end()) ?? [];
            if (stopped) return;
            if (received.length > 0) {
              next = renderAgentMessages(received);
              break;
            }
            running = own().filter((run) => run.status === "running");
          }
          if (next !== null) continue;
          const unseen = own().filter(
            (run) =>
              (run.status === "completed" || run.status === "failed") &&
              !seen.has(completion(run)),
          );
          for (const run of unseen) seen.add(completion(run));
          if (unseen.length > 0) {
            next = renderCompletionNotice(unseen.map(completionEnvelope));
            continue;
          }
          // Finishing closes the inbox unless something is held, so nothing is accepted unread.
          const late = (await inbox?.finish()) ?? [];
          if (late.length > 0) next = renderAgentMessages(late);
        }
        settled = true;
      } finally {
        // A session that errors or stops early leaves no run working for it.
        if (!settled) await interruptOwn();
      }
    },
    async interrupt(session) {
      stopped = true;
      runs = session.agentRuns ?? runs;
      await interruptOwn();
    },
  };
}

function completionEnvelope(run: AgentRunSummary): ChildCompletionEnvelope {
  const completed = run.completed_at;
  return {
    id: run.agent_run_id,
    agent: run.agent_name,
    label: run.label,
    status: run.status === "failed" ? "failed" : "completed",
    ...(run.output
      ? { output_preview: run.output.slice(0, OUTPUT_PREVIEW_CHARS) }
      : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(completed !== undefined && completed >= run.started_at
      ? { duration_ms: completed - run.started_at }
      : {}),
  };
}

/** Pi's "to expand" key hint for a tool's rendered result, on a Pi new enough to have one. */
export function expandHint(context: unknown): string | undefined {
  const { keyHint } = context as {
    keyHint?: (id: string, label: string) => string;
  };
  return keyHint?.("app.tools.expand", "to expand");
}
