import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import {
  createAgentSessionInternal,
  type RecipeSessionHandle,
} from "../src/session.js";
import { cleanEnv } from "../src/test-utils.js";
import { writeAgentRecipe } from "./helpers/agent-session.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("session.max_concurrency in an embedded session", () => {
  it.each([
    { agent: 6, host: undefined, atOnce: 6 },
    { agent: undefined, host: undefined, atOnce: 4 },
    { agent: 6, host: 2, atOnce: 2 },
  ])(
    "runs $atOnce at once when the agent allows $agent and the host sets $host",
    async ({ agent, host, atOnce }) => {
      const root = mkdtempSync(join(tmpdir(), "pi-recipe-max-concurrency-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const cwd = join(root, "project");
      mkdirSync(cwd);
      const credentials = new InMemoryCredentialStore();
      await credentials.modify("openai", async () => ({
        type: "api_key",
        key: "test",
      }));
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => (finish = resolve));
      const prompted = vi.fn(() => finished);
      const handle = await createAgentSessionInternal({
        recipe: resolveRecipe({
          recipeDir: writeAgentRecipe(
            root,
            agent ? ["session:", `  max_concurrency: ${agent}`] : [],
          ),
        }),
        agentName: "main",
        sessionRole: "root",
        cwd,
        env: cleanEnv(),
        credentials,
        ...(host ? { inProcessRunController: { concurrency: host } } : {}),
        sessionFactory: async () =>
          ({
            session: {
              messages: [{ role: "assistant", content: "done" }],
              prompt: prompted,
              steer: async () => {},
              abort: async () => {},
            },
            dispose: async () => {},
          }) as unknown as RecipeSessionHandle,
      });
      cleanups.push(() => handle.dispose());

      const runs = await Promise.all(
        Array.from({ length: 8 }, () =>
          handle.agentRuns.start({ name: "explorer", prompt: "go" }),
        ),
      );
      await vi.waitFor(() => expect(prompted).toHaveBeenCalledTimes(atOnce));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(prompted).toHaveBeenCalledTimes(atOnce);
      finish();
      await Promise.all(
        runs.map((run) => handle.agentRuns.wait(run.agent_run_id)),
      );
      expect(prompted).toHaveBeenCalledTimes(8);
    },
  );

  it.each([
    { host: undefined, passed: undefined },
    { host: 2, passed: 2 },
  ])(
    "passes a subagent the host's limit ($host), never its parent's own",
    async ({ host, passed }) => {
      const root = mkdtempSync(join(tmpdir(), "pi-recipe-max-concurrency-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const recipeDir = writeAgentRecipe(root);
      const agent = (name: string, subagent: string, limit: number) =>
        writeFileSync(
          join(recipeDir, "defs", `${name}.yaml`),
          `name: ${name}\nmodel:\n  name: openai/gpt-4.1\nsubagents: [${subagent}]\nsession:\n  max_concurrency: ${limit}\n`,
        );
      agent("main", "explorer", 6);
      agent("explorer", "main", 3);
      const recipe = resolveRecipe({ recipeDir });
      const child = vi.fn(
        async (_options: { inProcessRunController?: object }) =>
          ({
            session: {
              messages: [{ role: "assistant", content: "done" }],
              prompt: async () => {},
              steer: async () => {},
              abort: async () => {},
            },
            dispose: async () => {},
          }) as unknown as RecipeSessionHandle,
      );
      const runs = createInProcessRunController({
        recipe,
        cwd: root,
        env: cleanEnv(),
        sessionConfig: recipe.selectAgent("main").sessionConfig,
        ...(host ? { concurrency: host } : {}),
        sessionFactory: child as never,
      });
      const run = await runs.start({ name: "explorer", prompt: "go" });
      await runs.wait(run.agent_run_id);
      expect(child).toHaveBeenCalledOnce();
      expect(child.mock.calls[0]![0]).toMatchObject({
        agentRun: { depth: 1 },
      });
      expect(child.mock.calls[0]![0].inProcessRunController ?? {}).toEqual(
        passed === undefined ? {} : { concurrency: passed },
      );
    },
  );
});
