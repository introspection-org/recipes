import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The folder a run works in: `given` resolved against the parent's working
 * directory, symlinks followed. Throws when it does not exist or is not a
 * directory, so nothing starts in the wrong place.
 */
export function resolveRunCwd(parentCwd: string, given: string): string {
  const path = resolve(parentCwd, given);
  let real: string;
  try {
    real = realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`cwd ${given} does not exist (resolved to ${path})`, {
        cause: error,
      });
    }
    throw error;
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`cwd ${given} is not a directory (resolved to ${real})`);
  }
  return real;
}

/**
 * Where a run started with `given` works, and `shown`, that folder when it is
 * not the parent's own, for the run's summary. Without `given`, the parent's.
 */
export function runCwd(
  parentCwd: string,
  given: string | undefined,
): { cwd: string; shown?: string } {
  if (!given) return { cwd: parentCwd };
  const cwd = resolveRunCwd(parentCwd, given);
  return cwd === realpathSync(parentCwd) ? { cwd } : { cwd, shown: cwd };
}
