import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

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

/** `cwd` for display: relative to `parentCwd` when inside it, else with `~` for the home folder. */
export function displayCwd(
  cwd: string,
  parentCwd: string,
  home = homedir(),
): string {
  const rel = relative(parentCwd, cwd);
  if (rel && !isAbsolute(rel) && rel.split(sep)[0] !== "..") return rel;
  if (home && (cwd === home || cwd.startsWith(`${home}${sep}`)))
    return `~${cwd.slice(home.length)}`;
  return cwd;
}

/**
 * Where a run started with `given` works, and `shown`, that folder for the
 * run's summary as `displayCwd` writes it, when it is not the parent's own.
 * Without `given`, the parent's.
 */
export function runCwd(
  parentCwd: string,
  given: string | undefined,
): { cwd: string; shown?: string } {
  if (!given) return { cwd: parentCwd };
  const cwd = resolveRunCwd(parentCwd, given);
  const parent = realpathSync(parentCwd);
  return cwd === parent ? { cwd } : { cwd, shown: displayCwd(cwd, parent) };
}
