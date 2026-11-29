// Batches the `agent` tool starts: one ordinary subagent run of the session per row, run by `runBatch`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentRunController } from "../agents.js";
import { resolveRunCwd } from "../agent-tool/run-cwd.js";
import type { BatchOutcome, RunBatchOptions } from "./index.js";
import { parseInputLines, validateInputLines } from "./lines.js";

/** What the `agent` tool's `batch` action asks for. */
interface AgentBatchRequest {
  name: string;
  /** The rows, or the path of a JSONL file of them (`rows.jsonl` or `@rows.jsonl`). */
  input: string | unknown[];
  concurrency?: number;
  directory?: string;
  /** The folder every row's run works in, relative to the session's working directory. */
  cwd?: string;
}

/** A batch as the `agent` tool reports it. */
export interface AgentBatchSummary {
  batch_id: string;
  agent: string;
  rows: number;
  running: number;
  queued: number;
  results_path: string;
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
  /**
   * Stops starting rows and steers each running row to wrap up, then closes
   * the rows still running after `graceMs`. Resolves once the batch has ended.
   */
  stopNow(id: string, graceMs: number): Promise<AgentBatchSummary>;
  /** Stops every batch starting rows, resolving once each has ended. */
  stopAll(): Promise<void>;
}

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
  /** The runs its rows started. */
  runIds: Set<string>;
  done: Promise<AgentBatchSummary>;
  stop: AbortController;
  cancel: AbortController;
  /** Rows whose run has started, and rows a resume found already done. */
  started: Set<string>;
  alreadyCompleted: number;
}

/** The `agent` tool's batches, each run through the session's own controller. */
export function createAgentBatches(deps: AgentBatchDeps): AgentBatches {
  const batches = new Map<string, Batch>();

  const live = (batch: Batch): AgentBatchSummary => {
    const rows = deps.controller
      .list()
      .filter(
        (run) => run.status === "running" && batch.runIds.has(run.agent_run_id),
      );
    const waiting = batch.stop.signal.aborted
      ? 0
      : batch.summary.rows - batch.started.size - batch.alreadyCompleted;
    return {
      ...batch.summary,
      running: rows.filter((run) => !run.queued).length,
      queued: rows.filter((run) => run.queued).length + Math.max(0, waiting),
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
      const { rows, input, key } = readRows(request.input, cwd);
      const runCwd = request.cwd ? resolveRunCwd(cwd, request.cwd) : undefined;
      const batchId = `batch-${createHash("sha256")
        .update(`${request.name}\u0000${key}`)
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
      const controller: AgentRunController = {
        ...deps.controller,
        async start(input) {
          if (input.label) started.add(input.label);
          const release = input.label ? deps.quiet?.(input.label) : undefined;
          try {
            const run = await deps.controller.start(
              runCwd ? { ...input, cwd: runCwd } : input,
            );
            runIds.add(run.agent_run_id);
            return run;
          } catch (error) {
            release?.();
            throw error;
          }
        },
      };
      const summary: AgentBatchSummary = {
        batch_id: batchId,
        agent: request.name,
        rows: rows.length,
        running: 0,
        queued: 0,
        results_path: join(directory, "results.jsonl"),
      };
      const batch: Batch = {
        summary,
        runIds,
        stop,
        cancel,
        started,
        alreadyCompleted: 0,
        done: deps
          .runBatch({
            agent: request.name,
            input,
            controller,
            directory,
            signal: stop.signal,
            cancel: cancel.signal,
            onProgress: async (progress) => {
              batch.alreadyCompleted = progress.already_completed;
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
                not_started: outcome.not_started,
                stopped: outcome.stopped,
              };
              return { ...summary };
            },
            (error: unknown) => {
              summary.error =
                error instanceof Error ? error.message : String(error);
              return { ...summary };
            },
          ),
      };
      batches.set(batchId, batch);
      return live(batch);
    },
    has: (id) => batches.has(id),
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
  input: string | unknown[];
  key: string;
} {
  if (Array.isArray(input)) {
    const rows = validateInputLines(input);
    return { rows, input, key: JSON.stringify(input) };
  }
  if (input === "@-") {
    throw new Error(
      "A tool call has no stdin: pass a .jsonl file, or the rows themselves",
    );
  }
  const given = input.startsWith("@") ? input.slice(1) : input;
  const path = isAbsolute(given) ? given : resolve(cwd, given);
  const rows = parseInputLines(readFileSync(path, "utf8"));
  return { rows, input: path, key: path };
}
