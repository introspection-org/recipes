// A subagent run's bash leaves processes in the background; closing or interrupting the run ends them.
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunProcesses } from "../src/child/run-processes.js";
import { createIsolatedChildSession } from "../src/child/session.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** An ended process may stay a zombie, still answering `kill(pid, 0)`, until its new parent reaps it. */
const gone = (pid: number) =>
  vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 2000 });

describe.skipIf(process.platform === "win32")(
  "a subagent run's background processes",
  () => {
    const cleanups: Array<() => void> = [];
    afterEach(() => {
      while (cleanups.length > 0) cleanups.pop()?.();
    });

    async function child() {
      const fixture = writeFixtureRecipe({ tools: ["bash"] });
      cleanups.push(fixture.cleanup);
      const credentials = new InMemoryCredentialStore();
      await credentials.modify("anthropic", async () => ({
        type: "api_key",
        key: "test-key",
      }));
      const handle = await createIsolatedChildSession({
        recipe: resolveRecipe({ recipeDir: fixture.recipeDir }),
        agentName: "agent",
        cwd: fixture.workspaceDir,
        env: cleanEnv(),
        credentials,
        credentialsResolved: true,
      });
      const bash = handle.session.agent.state.tools.find(
        (tool) => tool.name === "bash",
      );
      // The way a runner starts a long job: in the background, output in a file.
      const result = await bash!.execute(
        "call-1",
        { command: "sleep 300 > /dev/null 2>&1 & echo $!" } as never,
        undefined,
        undefined,
      );
      const pid = Number((result.content[0] as { text: string }).text.trim());
      cleanups.push(() => {
        if (alive(pid)) process.kill(pid, "SIGKILL");
      });
      return { handle, pid };
    }

    it("ends them when the run is interrupted", async () => {
      const { handle, pid } = await child();
      try {
        expect(alive(pid)).toBe(true);
        await handle.interrupt();
        await gone(pid);
      } finally {
        await handle.dispose();
      }
    }, 20_000);

    it("ends them when the run is closed", async () => {
      const { handle, pid } = await child();
      expect(alive(pid)).toBe(true);
      await handle.dispose();
      await gone(pid);
    }, 20_000);
  },
);

describe.skipIf(process.platform === "win32")("a tracked bash command", () => {
  it("runs, and records its group, under a directory whose name has a quote", () => {
    const root = mkdtempSync(join(tmpdir(), "run-processes-"));
    try {
      const dir = join(root, 'it\'s "here" $HOME');
      mkdirSync(dir);
      const command = createRunProcesses(dir).track("echo hello");
      expect(execFileSync("bash", ["-c", command], { encoding: "utf8" })).toBe(
        "hello\n",
      );
      const [group, ...started] = readFileSync(
        join(dir, "process-groups"),
        "utf8",
      )
        .trim()
        .split(/\s+/);
      expect(Number(group)).toBeGreaterThan(1);
      expect(started.join(" ")).not.toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")(
  "ending a run's processes",
  () => {
    it("leaves a group whose id was reused by a process started later", async () => {
      const root = mkdtempSync(join(tmpdir(), "run-processes-"));
      const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
      try {
        // The run recorded this id when another leader, started at another time, had it.
        appendFileSync(
          join(root, "process-groups"),
          `${other.pid} not-this-process\n`,
        );
        await createRunProcesses(root).end(0);
        expect(alive(other.pid!)).toBe(true);
      } finally {
        if (alive(other.pid!)) process.kill(-other.pid!, "SIGKILL");
        rmSync(root, { recursive: true, force: true });
      }
    });
  },
);
