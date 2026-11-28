// A subagent run's bash leaves processes in the background; closing or interrupting the run ends them.
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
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
        expect(alive(pid)).toBe(false);
      } finally {
        await handle.dispose();
      }
    }, 20_000);

    it("ends them when the run is closed", async () => {
      const { handle, pid } = await child();
      expect(alive(pid)).toBe(true);
      await handle.dispose();
      expect(alive(pid)).toBe(false);
    }, 20_000);
  },
);
