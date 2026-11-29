// A message to a run still queued for a slot is held, and comes with its first prompt.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentInbox, AgentMessageBus } from "../src/child/messages.js";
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
            pendingMessageCount: 0,
            clearQueue: () => ({ steering: [], followUp: [] }),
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

  it("leaves no run behind when its label is refused", async () => {
    const { recipeDir, workspaceDir, cleanup } = writeFixtureRecipe({
      subagents: ["helper"],
    });
    cleanups.push(cleanup);
    const controller = createInProcessRunController({
      recipe: resolveRecipe({ recipeDir }),
      cwd: workspaceDir,
      env: cleanEnv(),
      messages: new AgentMessageBus(),
      sessionFactory: async () => {
        throw new Error("never started");
      },
    });
    await expect(
      controller.start({ name: "helper", prompt: "go", label: "agent-run-99" }),
    ).rejects.toThrow("reads as a run id");
    expect(controller.list()).toEqual([]);
  });

  it("takes messages for a finished run resumed while it waits for a session slot", async () => {
    const { recipeDir, workspaceDir, cleanup } = writeFixtureRecipe({
      subagents: ["helper"],
    });
    cleanups.push(cleanup);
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
            prompt: vi.fn(async () => {
              await new Promise<void>((resolve) => gates.push(resolve));
            }),
            steer: vi.fn(async () => {}),
            followUp: vi.fn(async () => {}),
            pendingMessageCount: 0,
            clearQueue: () => ({ steering: [], followUp: [] }),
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
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates.shift()!();
    await controller.wait(first.agent_run_id);
    const second = await controller.start({
      name: "helper",
      prompt: "two",
      label: "second",
    });
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    // The finished run is resumed, and waits for the slot the second holds.
    await controller.message(first.agent_run_id, "once more");
    await expect(
      bus.send(second.agent_run_id, "first", "and this"),
    ).resolves.toBe("first");
    gates.shift()!();
    await controller.shutdown();
  });

  it("delivers concurrent senders' messages in send order", async () => {
    const sent: string[] = [];
    const inbox = new AgentInbox(async (batch) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      sent.push(...batch.map((message) => message.text));
    });
    const message = (text: string, deliver: "steer" | "followUp") => ({
      from: "x",
      fromId: "agent-run-9",
      text,
      deliver,
    });
    await inbox.deliver(message("first", "followUp"));
    await Promise.all([
      inbox.deliver(message("second", "steer")),
      inbox.deliver(message("third", "steer")),
    ]);
    expect(sent).toEqual(["first", "second", "third"]);
  });
});
