import { DEFAULT_SUBAGENT_CONCURRENCY } from "../run-controller.js";

/**
 * The session's subagent slots. A run beyond the limit waits its turn. The
 * limit is the host's, or the default, which a running batch raises to its own
 * `concurrency`.
 */
export function createSubagentSlots<Run extends { queued?: boolean }>(
  host: number | undefined,
) {
  const batches = new Set<{ rows: number }>();
  const waiting: Array<{ run: Run; resolve(held: boolean): void }> = [];
  let active = 0;
  const limit = () =>
    host !== undefined
      ? Math.max(1, host)
      : Math.max(
          DEFAULT_SUBAGENT_CONCURRENCY,
          ...[...batches].map(({ rows }) => rows),
        );
  const startWaiting = () => {
    while (waiting.length > 0 && active < limit()) {
      const next = waiting.shift()!;
      active += 1;
      next.run.queued = false;
      next.resolve(true);
    }
  };
  return {
    /** A slot for `run`, at once or once a running run ends; false when it left the queue without one. */
    take(run: Run): Promise<boolean> {
      if (active < limit()) {
        active += 1;
        return Promise.resolve(true);
      }
      run.queued = true;
      return new Promise((resolve) => waiting.push({ run, resolve }));
    },
    free() {
      active -= 1;
      startWaiting();
    },
    leave(run: Run) {
      const index = waiting.findIndex((entry) => entry.run === run);
      if (index < 0) return;
      const [entry] = waiting.splice(index, 1);
      run.queued = false;
      entry!.resolve(false);
    },
    /** Raises the limit to `rows` until the returned function is called. */
    raise(rows: number): () => void {
      const batch = { rows };
      batches.add(batch);
      startWaiting();
      return () => batches.delete(batch);
    },
  };
}
