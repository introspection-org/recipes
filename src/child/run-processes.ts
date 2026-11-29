// The process groups a subagent run's bash commands start, so closing or
// interrupting the run ends what it left running in the background.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "../shell-quote.js";

/** A run's bash process groups, and a way to end them. */
export interface RunProcesses {
  /** The command, recording its shell's process group first. */
  track(command: string): string;
  /** End every group the run's commands started: SIGTERM, then SIGKILL after `graceMs`. */
  end(graceMs?: number): Promise<void>;
}

const DEFAULT_GRACE_MS = 5000;
const POLL_MS = 100;

/**
 * Pi spawns each bash command detached, so its shell leads a process group
 * that a command's `&` children stay in after the shell exits. Recording each
 * shell's `$$` (its group id) in `dir` lets the run end those children.
 */
export function createRunProcesses(dir: string): RunProcesses {
  const file = join(dir, "process-groups");
  if (process.platform === "win32") {
    // Pi doesn't detach on Windows, so there is no group to record.
    return { track: (command) => command, end: async () => {} };
  }
  return {
    track: (command) =>
      `printf '%s\\n' "$$" >> ${shellQuote(file)}; ${command}`,
    async end(graceMs = DEFAULT_GRACE_MS) {
      const groups = recordedGroups(file);
      rmSync(file, { force: true });
      const live = groups.filter((group) => signal(group, "SIGTERM"));
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && live.some((group) => signal(group, 0)))
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      for (const group of live) signal(group, "SIGKILL");
    },
  };
}

function recordedGroups(file: string): number[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return [
    ...new Set(
      text
        .split("\n")
        .map(Number)
        .filter((group) => Number.isInteger(group) && group > 1),
    ),
  ];
}

/** Signal a whole group; false when it no longer exists. */
function signal(group: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-group, sig);
    return true;
  } catch (error) {
    // macOS answers EPERM for a group left with only zombies; neither it nor a reused id is ours to signal.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw error;
  }
}
