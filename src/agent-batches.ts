// Batches the `agent` tool starts: one ordinary subagent run of the session per row, run by `runBatch`.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentRunController } from "./agents.js";
import type { BatchOutcome, RunBatchOptions } from "./batch/index.js";
import { parseInputLines, validateInputLines } from "./batch/lines.js";

/** What the `agent` tool's `batch` action asks for. */
interface AgentBatchRequest {
  name: string;
  /** The rows, or the path of a JSONL file of them (`rows.jsonl` or `@rows.jsonl`). */
  input: string | unknown[];
  concurrency?: number;
  directory?: string;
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
  /** Stops every batch starting rows, resolving once each has ended. */
  stopAll(): Promise<void>;
}

export interface AgentBatchDeps {
  controller: AgentRunController;
  runBatch(options: RunBatchOptions): Promise<BatchOutcome>;
  /** The session's working directory, where relative paths and the runs area are. */
  cwd(): string;
  /** A row's label, before its run starts, so its completion is not also announced on its own. */
  quiet?(label: string): void;
}

interface Batch {
  summary: AgentBatchSummary;
  labels: ReadonlySet<string>;
  done: Promise<AgentBatchSummary>;
  stop: AbortController;
}

/** The `agent` tool's batches, each run through the session's own controller. */
export function createAgentBatches(deps: AgentBatchDeps): AgentBatches {
  const batches = new Map<string, Batch>();

  const live = (batch: Batch): AgentBatchSummary => {
    const rows = deps.controller
      .list()
      .filter(
        (run) => run.status === "running" && batch.labels.has(run.label ?? ""),
      );
    return {
      ...batch.summary,
      running: rows.filter((run) => !run.queued).length,
      queued: rows.filter((run) => run.queued).length,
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
      const labels = new Set(rows.map((row) => row.custom_id));
      const stop = new AbortController();
      const controller: AgentRunController = {
        ...deps.controller,
        async start(input) {
          if (input.label) deps.quiet?.(input.label);
          return await deps.controller.start(input);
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
        labels,
        stop,
        done: deps
          .runBatch({
            agent: request.name,
            input,
            controller,
            directory,
            signal: stop.signal,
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
