import { afterEach, expect, it, vi } from "vitest";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import type { RecipeSessionHandle } from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

it("keeps the last tool as a running line's activity between tools", async () => {
  const fixture = writeFixtureRecipe({ subagents: ["helper"] });
  cleanups.push(fixture.cleanup);
  let releaseThinking!: () => void;
  const thinking = new Promise<void>((resolve) => (releaseThinking = resolve));
  let onEvent:
    ((event: { type: string; toolName?: string }) => void) | undefined;
  const controller = createInProcessRunController({
    recipe: resolveRecipe({ recipeDir: fixture.recipeDir }),
    cwd: fixture.workspaceDir,
    env: cleanEnv(),
    sessionFactory: async (options) => {
      onEvent = options.onEvent as typeof onEvent;
      return {
        session: {
          messages: [{ role: "assistant", content: "done" }],
          prompt: vi.fn(async () => {
            onEvent?.({ type: "tool_execution_start", toolName: "search" });
            onEvent?.({ type: "tool_execution_end", toolName: "search" });
            await thinking;
          }),
          steer: vi.fn(async () => {}),
          abort: vi.fn(async () => {}),
        },
        dispose: vi.fn(async () => {}),
      } as unknown as RecipeSessionHandle;
    },
  });
  const run = await controller.start({ name: "helper", prompt: "first" });
  await vi.waitFor(() =>
    expect(controller.get(run.agent_run_id)?.current_activity).toBe("search"),
  );
  expect(controller.get(run.agent_run_id)?.current_tool).toBeUndefined();
  releaseThinking();
  await controller.wait(run.agent_run_id);
  await controller.close(run.agent_run_id);
});
