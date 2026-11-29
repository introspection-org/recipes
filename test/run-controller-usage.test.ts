// The in-process run controller adds up each run's model usage, for hosts that report it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import type { RecipeSessionHandle } from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";

describe("in-process run usage", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("adds up a run's model usage from its assistant messages", async () => {
    const { recipeDir, workspaceDir, cleanup } = writeFixtureRecipe({
      subagents: ["helper"],
    });
    cleanups.push(cleanup);
    let onEvent: ((event: unknown) => void) | undefined;
    const message = (output: number) => ({
      type: "message_end",
      message: {
        role: "assistant",
        usage: {
          input: 100,
          output,
          cacheRead: 10,
          cacheWrite: 0,
          cost: { total: 0.01 },
        },
      },
    });
    const controller = createInProcessRunController({
      recipe: resolveRecipe({ recipeDir }),
      cwd: workspaceDir,
      env: cleanEnv(),
      sessionFactory: async (options) => {
        onEvent = options.onEvent as typeof onEvent;
        return {
          session: {
            messages: [{ role: "assistant", content: "done" }],
            prompt: vi.fn(async () => {
              onEvent?.(message(20));
              onEvent?.({ type: "message_end", message: { role: "user" } });
              onEvent?.(message(30));
            }),
            steer: vi.fn(async () => {}),
            abort: vi.fn(async () => {}),
          },
          dispose: vi.fn(async () => {}),
        } as unknown as RecipeSessionHandle;
      },
    });
    const run = await controller.start({ name: "helper", prompt: "go" });
    const completed = await controller.wait(run.agent_run_id);
    expect(completed.usage).toEqual({
      input_tokens: 200,
      output_tokens: 50,
      cache_read_tokens: 20,
      cache_write_tokens: 0,
      cost_usd: 0.02,
    });
  });
});
