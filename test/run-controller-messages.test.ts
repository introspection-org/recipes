// A message to a run still queued for a slot is held, and comes with its first prompt.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentMessageBus } from "../src/child/messages.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import type { RecipeSessionHandle } from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";

describe("in-process queued run messages", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("holds a message for a queued run until its session is up", async () => {
    const { recipeDir, workspaceDir, cleanup } = writeFixtureRecipe({
      subagents: ["helper"],
    });
    cleanups.push(cleanup);
    const prompts: string[] = [];
    const gates: Array<() => void> = [];
    const bus = new AgentMessageBus();
    const controller = createInProcessRunController({
      recipe: resolveRecipe({ recipeDir }),
      cwd: workspaceDir,
      env: cleanEnv(),
      concurrency: 1,
      messages: bus,
      sessionFactory: async () =>
        ({
          session: {
            messages: [{ role: "assistant", content: "done" }],
            prompt: vi.fn(async (text: string) => {
              prompts.push(text);
              await new Promise<void>((resolve) => gates.push(resolve));
            }),
            steer: vi.fn(async () => {}),
            followUp: vi.fn(async () => {}),
            abort: vi.fn(async () => {}),
          },
          dispose: vi.fn(async () => {}),
        }) as unknown as RecipeSessionHandle,
    });
    const first = await controller.start({
      name: "helper",
      prompt: "one",
      label: "first",
    });
    await controller.start({ name: "helper", prompt: "two", label: "second" });
    await vi.waitFor(() => expect(prompts).toHaveLength(1));

    await bus.send(first.agent_run_id, "second", "start with the hard part");
    gates.shift()!();
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toContain("two");
    expect(prompts[1]).toContain("start with the hard part");
    gates.shift()!();
    await controller.shutdown();
  });
});
