// The process groups a subagent run's bash commands start, so closing or
// interrupting the run ends what it left running in the background.
import { execFileSync } from "node:child_process";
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
/** The shell's own start time: /proc's starttime on Linux, ps's on macOS, matching `startedAt`. */
const STARTED =
  "if [ -r /proc/$$/stat ]; then sed 's/.*) //' /proc/$$/stat | cut -d' ' -f20; else ps -o lstart= -p $$ | tr -s ' ' | sed 's/^ //;s/ $//'; fi";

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
      `printf '%s %s\\n' "$$" "$(${STARTED})" >> ${shellQuote(file)}; ${command}`,
    async end(graceMs = DEFAULT_GRACE_MS) {
      const groups = recordedGroups(file);
      rmSync(file, { force: true });
      // A group id is reused only by a new process with that pid, so a leader started at another time is not ours.
      const ours = groups.filter(({ group, started }) => {
        const now = startedAt(group);
        return now === undefined || started === "" || now === started;
      });
      const live = ours
        .map(({ group }) => group)
        .filter((group) => signal(group, "SIGTERM"));
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && live.some((group) => signal(group, 0)))
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      for (const group of live) signal(group, "SIGKILL");
    },
  };
}

function recordedGroups(
  file: string,
): Array<{ group: number; started: string }> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const groups = new Map<number, string>();
  for (const line of text.split("\n")) {
    const [id, ...rest] = line.trim().split(/\s+/);
    const group = Number(id);
    if (Number.isInteger(group) && group > 1 && !groups.has(group))
      groups.set(group, rest.join(" "));
  }
  return [...groups].map(([group, started]) => ({ group, started }));
}

/** When `pid` started, as the shell records it; undefined when no such process runs. */
function startedAt(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (process.platform === "linux") return undefined;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
    });
    return out.trim().split(/\s+/).join(" ") || undefined;
  } catch (error) {
    // ps exits 1 when no process has that pid.
    if ((error as { status?: number }).status === 1) return undefined;
    throw error;
  }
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
