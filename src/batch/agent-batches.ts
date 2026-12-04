// Batches the `agent` tool starts: one ordinary subagent run of the session per row, run by `runBatch`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentRunController, AgentRunSummary } from "../agents.js";
import { combinedUsage } from "../child/agent-completions.js";
import { resolveRunCwd } from "../agent-tool/run-cwd.js";
import {
  asksForRunModel,
  notStartedOnRunModel,
  runModelUnsupported,
  runModelFields,
  startedOnRunModel,
  type RecipeRunModel,
} from "../recipe/run-model.js";
import type { BatchOutcome, RunBatchOptions } from "./index.js";
import {
  parseInputLine,
  parseInputLines,
  validateInputLines,
} from "./lines.js";

/** What the `agent` tool's `batch` action asks for. */
interface AgentBatchRequest {
  name: string;
  /** The rows, or the path of a JSONL file of them (`rows.jsonl` or `@rows.jsonl`). */
  input: string | unknown[];
  concurrency?: number;
  directory?: string;
  /** The folder every row's run works in, relative to the session's working directory. */
  cwd?: string;
  /** The model every row's run starts on, one its agent allows (`AgentRunController.start`'s `model`). */
  model?: string;
  /** The thinking level every row's run uses instead of its agent's. */
  thinkingLevel?: ThinkingLevel;
  /** Rows in a row that fail fast before the batch pauses; 0 never pauses. Default 3. */
  pause_after_failures?: number;
  /** How soon after its start a failed row counts as failing fast. Default 60. */
  fast_failure_seconds?: number;
}

/** A batch as the `agent` tool reports it. */
export interface AgentBatchSummary {
  batch_id: string;
  agent: string;
  /** The model its rows were started on, when the call chose one. */
  model?: string;
  /** The thinking level its rows were started with, when the call chose one. */
  thinking_level?: ThinkingLevel;
  rows: number;
  running: number;
  queued: number;
  /** Rows settled, this batch's and those a resume found already done. */
  done?: number;
  /** Its rows' model usage so far, settled and running. */
  usage?: { input_tokens: number; output_tokens: number; cost_usd: number };
  results_path: string;
  /** Why the batch stopped starting rows: its last rows failed fast. Starting it again resumes it. */
  paused?: string;
  /** Rows that cannot carry on and wait for a reply; no new row starts while any is. */
  blocked?: Array<{ custom_id: string; reason: string }>;
  /** Set once the batch has ended. */
  outcome?: Pick<
    BatchOutcome,
    "completed" | "failed" | "already_completed" | "not_started" | "stopped"
  >;
  error?: string;
}

export interface AgentBatches {
  start(request: AgentBatchRequest): AgentBatchSummary;
  has(id: string): boolean;
  summary(id: string): AgentBatchSummary;
  /** Resolves when the batch ends, with its outcome or error. */
  settled(id: string): Promise<AgentBatchSummary>;
  /** Stops starting rows; the rows in flight finish. */
  stop(id: string): AgentBatchSummary;
  /** Resolves while any row is blocked, at once if one is, or when `signal` aborts. */
  untilBlocked(id: string, signal?: AbortSignal): Promise<void>;
  /** Sends `text` to each blocked row, as the reply it waits for; returns the rows it reached. */
  messageBlocked(id: string, text: string): Promise<string[]>;
  /**
   * Stops starting rows and steers each running row to wrap up, then closes
   * the rows still running after `graceMs`. Resolves once the batch has ended.
   */
  stopNow(id: string, graceMs: number): Promise<AgentBatchSummary>;
  /** Stops every batch starting rows, resolving once each has ended. */
  stopAll(): Promise<void>;
}

const DEFAULT_PAUSE_AFTER_FAILURES = 3;
const DEFAULT_FAST_FAILURE_SECONDS = 60;
const PAUSE_REASON_CHARS = 200;

const BATCH_STOP_MESSAGE =
  "This batch is being stopped. Stop your work now: end anything you started (for an eval run, `introspection eval stop <your run>`), then reply with what you have so far.";

export interface AgentBatchDeps {
  controller: AgentRunController;
  runBatch(options: RunBatchOptions): Promise<BatchOutcome>;
  /** The session's working directory, where relative paths and the runs area are. */
  cwd(): string;
  /**
   * A row's label, before its run starts, so its completion is not also
   * announced on its own. Returns what lifts the mark when the start fails.
   */
  quiet?(label: string): () => void;
}

interface Batch {
  summary: AgentBatchSummary;
  untilBlocked(signal?: AbortSignal): Promise<void>;
  /** The runs its rows started. */
  runIds: Set<string>;
  done: Promise<AgentBatchSummary>;
  stop: AbortController;
  cancel: AbortController;
  /** Rows whose run has started, and rows a resume found already done. */
  started: Set<string>;
  alreadyCompleted: number;
  settledRows: number;
  /** The usage of rows whose runs the controller has forgotten. */
  forgotten: BatchUsage;
}

type BatchUsage = NonNullable<AgentBatchSummary["usage"]>;

function addUsage(total: BatchUsage, run: AgentRunSummary | null): void {
  const usage = run && combinedUsage(run.usage, run.reported_usage);
  if (!usage) return;
  total.input_tokens += usage.input_tokens ?? 0;
  total.output_tokens += usage.output_tokens;
  total.cost_usd += usage.cost_usd;
}

/** The `agent` tool's batches, each run through the session's own controller. */
export function createAgentBatches(deps: AgentBatchDeps): AgentBatches {
  const batches = new Map<string, Batch>();

  const live = (batch: Batch): AgentBatchSummary => {
    const runs = [...batch.runIds].map((id) => deps.controller.get(id));
    const rows = runs.filter(
      (run) => run?.status === "running",
    ) as AgentRunSummary[];
    const usage = { ...batch.forgotten };
    for (const run of runs) addUsage(usage, run);
    const blocked = rows.flatMap((run) =>
      run.blocked === undefined
        ? []
        : [{ custom_id: run.label, reason: run.blocked }],
    );
    const waiting =
      batch.stop.signal.aborted && !batch.summary.paused
        ? 0
        : batch.summary.rows - batch.started.size - batch.alreadyCompleted;
    return {
      ...batch.summary,
      running: rows.filter((run) => !run.queued).length,
      queued: rows.filter((run) => run.queued).length + Math.max(0, waiting),
      done: batch.settledRows + batch.alreadyCompleted,
      usage,
      ...(blocked.length > 0 ? { blocked } : {}),
    };
  };

  const require = (id: string): Batch => {
    const batch = batches.get(id);
    if (!batch) throw new Error(`Unknown batch ${id}`);
    return batch;
  };

  return {
    start(request) {
      const cwd = deps.cwd();
      const { rows, values, input, key } = readRows(request.input, cwd);
      const runCwd = request.cwd ? resolveRunCwd(cwd, request.cwd) : undefined;
      const rowCwds = new Map<string, string>();
      for (const [index, row] of rows.entries()) {
        const given = (values[index] as { cwd?: unknown }).cwd;
        if (given === undefined) continue;
        if (typeof given !== "string" || !given) {
          throw new Error(`row ${row.custom_id}: cwd must be a folder path`);
        }
        rowCwds.set(row.custom_id, resolveRunCwd(cwd, given));
      }
      const lineFolder = (id: string) => rowCwds.get(id) ?? runCwd;
      // The folders are part of the batch, so the same rows in another checkout never resume these results.
      const folders =
        runCwd || rowCwds.size > 0
          ? `\u0000${JSON.stringify([runCwd ?? null, [...rowCwds].sort()])}`
          : "";
      // So is the model: the same rows on another model are another batch, never resumed from these results.
      const asked: RecipeRunModel = {
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(request.thinkingLevel !== undefined
          ? { thinkingLevel: request.thinkingLevel }
          : {}),
      };
      // Refused before any row starts: a controller that cannot choose the model would run every row on another.
      if (asksForRunModel(asked) && !deps.controller.supportsRunModel) {
        throw new Error(runModelUnsupported());
      }
      const runModel = asksForRunModel(asked)
        ? JSON.stringify([asked.model ?? null, asked.thinkingLevel ?? null])
        : undefined;
      const model = runModel ? `\u0000${runModel}` : "";
      const batchId = `batch-${createHash("sha256")
        .update(`${request.name}\u0000${key}${folders}${model}`)
        .digest("hex")
        .slice(0, 12)}`;
      const existing = batches.get(batchId);
      if (existing && !existing.summary.outcome && !existing.summary.error) {
        throw new Error(`${batchId} is already running`);
      }
      const directory = request.directory
        ? resolve(cwd, request.directory)
        : join(cwd, ".pi", "agents", "batches", batchId);
      const runIds = new Set<string>();
      const stop = new AbortController();
      const cancel = new AbortController();
      const started = new Set<string>();
      const startedAt = new Map<string, number>();
      const pauseAfter =
        request.pause_after_failures ?? DEFAULT_PAUSE_AFTER_FAILURES;
      const fastMs =
        (request.fast_failure_seconds ?? DEFAULT_FAST_FAILURE_SECONDS) * 1000;
      let fastFailures = 0;
      const wakers = new Set<() => void>();
      const wake = () => {
        for (const waker of wakers) waker();
        wakers.clear();
      };
      stop.signal.addEventListener("abort", wake, { once: true });
      const changed = () => new Promise<void>((resolve) => wakers.add(resolve));
      // Rows whose session has started, and those the pause took out of the session queue.
      const admitted = new Set<string>();
      const unstarted = new Set<string>();
      const anyBlocked = () =>
        [...runIds].some(
          (id) => deps.controller.get(id)?.blocked !== undefined,
        );
      const closed = new Map<string, AgentRunSummary>();
      const closeUnstarted = async () => {
        for (const runId of [...runIds]) {
          const run = deps.controller.get(runId);
          if (run?.status !== "running" || admitted.has(run.label)) continue;
          unstarted.add(runId);
          await deps.controller.close(runId);
        }
      };
      const controller: AgentRunController = {
        ...deps.controller,
        async start(input) {
          if (input.label) {
            started.add(input.label);
            startedAt.set(input.label, Date.now());
          }
          const release = input.label ? deps.quiet?.(input.label) : undefined;
          const at = input.label ? lineFolder(input.label) : runCwd;
          try {
            const onUpdate = input.onUpdate;
            const label = input.label;
            const run = await deps.controller.start({
              ...input,
              ...(at ? { cwd: at } : {}),
              ...asked,
              // Checked when the row gets its session slot, so a row queued for one holds too.
              admit() {
                if (anyBlocked() || summary.paused !== undefined)
                  return changed();
                if (label) {
                  admitted.add(label);
                  // A failure is fast or slow from here, not from the time it waited for a slot.
                  startedAt.set(label, Date.now());
                }
                return true;
              },
              onUpdate(update) {
                wake();
                return onUpdate?.(update);
              },
            });
            runIds.add(run.agent_run_id);
            // Defence in depth: a controller that declares the capability but started the row on another model fails it.
            if (!startedOnRunModel(run, asked)) {
              await deps.controller.close(run.agent_run_id).catch(() => {});
              throw new Error(notStartedOnRunModel(run.agent_run_id));
            }
            return run;
          } catch (error) {
            release?.();
            throw error;
          }
        },
        // A run that reported its work failed is a failed row, however its turn ended.
        async wait(id, signal) {
          const run = await deps.controller.wait(id, signal);
          // Never started, so the runner records it canceled and a resume runs it.
          if (unstarted.has(id)) return { ...run, status: "running" };
          return run.status === "completed" &&
            run.reported_failure !== undefined
            ? { ...run, status: "failed", error: run.reported_failure }
            : run;
        },
        // A run's last summary comes from its close: the controller drops the run then, before the batch forgets it.
        async close(id) {
          const run = await deps.controller.close(id);
          if (runIds.has(id)) closed.set(id, run);
          return run;
        },
        forget(id) {
          wake();
          if (runIds.delete(id))
            addUsage(
              batch.forgotten,
              closed.get(id) ?? deps.controller.get(id),
            );
          closed.delete(id);
          deps.controller.forget?.(id);
        },
      };
      const summary: AgentBatchSummary = {
        batch_id: batchId,
        agent: request.name,
        ...runModelFields(asked),
        rows: rows.length,
        running: 0,
        queued: 0,
        done: 0,
        usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
        results_path: join(directory, "results.jsonl"),
      };
      const batch: Batch = {
        summary,
        async untilBlocked(signal) {
          const onAbort = () => wake();
          signal?.addEventListener("abort", onAbort, { once: true });
          try {
            while (!anyBlocked() && !signal?.aborted) await changed();
          } finally {
            signal?.removeEventListener("abort", onAbort);
          }
        },
        runIds,
        stop,
        cancel,
        started,
        alreadyCompleted: 0,
        settledRows: 0,
        forgotten: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
        done: deps
          .runBatch({
            agent: request.name,
            input,
            controller,
            directory,
            lineFolder,
            ...(runModel ? { runModel } : {}),
            beforeLine: async () => {
              while (anyBlocked() && !stop.signal.aborted) await changed();
            },
            signal: stop.signal,
            cancel: cancel.signal,
            onResult: async (result) => {
              const at = startedAt.get(result.custom_id);
              if (at === undefined) return;
              if (result.result.type === "errored") {
                if (Date.now() - at >= fastMs) fastFailures = 0;
                else fastFailures += 1;
              } else if (result.result.type !== "canceled") fastFailures = 0;
              if (
                pauseAfter > 0 &&
                fastFailures >= pauseAfter &&
                !summary.paused
              ) {
                const message = result.result.error?.message ?? "";
                summary.paused = (message.split("\n")[0] ?? "").slice(
                  0,
                  PAUSE_REASON_CHARS,
                );
                stop.abort();
                await closeUnstarted();
              }
            },
            onProgress: async (progress) => {
              batch.alreadyCompleted = progress.already_completed;
              batch.settledRows = progress.completed + progress.failed;
            },
            ...(request.concurrency !== undefined
              ? { concurrency: request.concurrency }
              : {}),
            log: () => {},
          })
          .then(
            (outcome) => {
              summary.outcome = {
                completed: outcome.completed,
                failed: outcome.failed,
                already_completed: outcome.already_completed,
                // Rows given as a list are read as a stream, which a stop leaves unread and uncounted.
                not_started: Math.max(
                  outcome.not_started,
                  rows.length -
                    outcome.completed -
                    outcome.failed -
                    outcome.already_completed,
                ),
                stopped: outcome.stopped,
              };
              return live(batch);
            },
            (error: unknown) => {
              summary.error =
                error instanceof Error ? error.message : String(error);
              return live(batch);
            },
          ),
      };
      batches.set(batchId, batch);
      return live(batch);
    },
    has: (id) => batches.has(id),
    untilBlocked: (id, signal) => require(id).untilBlocked(signal),
    async messageBlocked(id, text) {
      const batch = require(id);
      const reached: string[] = [];
      for (const runId of batch.runIds) {
        const run = deps.controller.get(runId);
        if (run?.status !== "running" || run.blocked === undefined) continue;
        await deps.controller.message(runId, text);
        reached.push(run.label);
      }
      return reached;
    },
    summary: (id) => live(require(id)),
    settled: (id) => require(id).done,
    stop(id) {
      const batch = require(id);
      batch.stop.abort();
      return live(batch);
    },
    async stopNow(id, graceMs) {
      const batch = require(id);
      batch.stop.abort();
      // Queued rows go first, so a slot a stopping row frees starts none of them.
      const queued = [...batch.runIds].filter(
        (runId) => deps.controller.get(runId)?.queued,
      );
      // A close leaves the queue before it awaits, so starting them all at once takes every queued row out first.
      await Promise.all(queued.map((runId) => deps.controller.close(runId)));
      for (const runId of batch.runIds) {
        if (deps.controller.get(runId)?.status !== "running") continue;
        await deps.controller.message(runId, BATCH_STOP_MESSAGE);
      }
      let timer: NodeJS.Timeout | undefined;
      const graceOver = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      });
      await Promise.race([batch.done, graceOver]);
      clearTimeout(timer);
      batch.cancel.abort();
      return await batch.done;
    },
    async stopAll() {
      for (const batch of batches.values()) batch.stop.abort();
      await Promise.all([...batches.values()].map((batch) => batch.done));
    },
  };
}

/**
 * The rows, checked by the same code `runBatch` uses, so a malformed row or a
 * repeated `custom_id` is refused before anything starts. `key` names the
 * input, so the same batch gets the same id and folder and resumes.
 */
function readRows(
  input: string | unknown[],
  cwd: string,
): {
  rows: Array<{ custom_id: string }>;
  /** The rows as given, for what `runBatch` does not read: a row's `cwd`. */
  values: unknown[];
  input: string | unknown[];
  key: string;
} {
  if (Array.isArray(input)) {
    const rows = validateInputLines(input);
    return { rows, values: input, input, key: JSON.stringify(input) };
  }
  if (input === "@-") {
    throw new Error(
      "A tool call has no stdin: pass a .jsonl file, or the rows themselves",
    );
  }
  const given = input.startsWith("@") ? input.slice(1) : input;
  const path = isAbsolute(given) ? given : resolve(cwd, given);
  const text = readFileSync(path, "utf8");
  const rows = parseInputLines(text);
  const values = text
    .split("\n")
    .filter((raw) => raw.trim())
    .map((raw, index) => parseInputLine(raw, `input line ${index + 1}`));
  return { rows, values, input: path, key: path };
}
