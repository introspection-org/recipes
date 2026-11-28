/**
 * A real child session gets `send_message` active whatever its agent's `tools`
 * list says, as `agent` is; and an `agent` wait whose signal is already aborted
 * returns at once even with an inbox listening.
 */

import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAgentTool,
  type AgentRunController,
  type AgentRunSummary,
} from "../src/agents.js";
import { AgentInbox, AgentMessageBus } from "../src/child/messages.js";
import {
  createIsolatedChildSession,
  type IsolatedChildSessionHandle,
} from "../src/child/session.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";

async function credentials(): Promise<InMemoryCredentialStore> {
  const store = new InMemoryCredentialStore();
  await store.modify("anthropic", async () => ({
    type: "api_key",
    key: "test-key",
  }));
  return store;
}

describe("send_message in a real child session", () => {
  const handles: IsolatedChildSessionHandle[] = [];
  const cleanups: Array<() => void> = [];
  afterEach(async () => {
    for (const handle of handles.splice(0))
      await handle.dispose().catch(() => {});
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it("is active for an agent whose tools list only bash", async () => {
    const fixture = writeFixtureRecipe({ tools: ["bash"] });
    cleanups.push(fixture.cleanup);
    const bus = new AgentMessageBus();
    const inbox = new AgentInbox(async () => {});
    bus.register({ id: "agent-run-1", inbox, accepting: () => true });

    const handle = await createIsolatedChildSession({
      recipe: resolveRecipe({ recipeDir: fixture.recipeDir }),
      agentName: "agent",
      cwd: fixture.workspaceDir,
      env: cleanEnv(),
      credentials: await credentials(),
      agentRunId: "agent-run-1",
      messages: { bus, id: "agent-run-1", inbox },
    });
    handles.push(handle);

    const active = handle.session.getActiveToolNames();
    expect(active).toContain("send_message");
    expect(active).toContain("bash");
  });

  it("tells the run its own name and id in its system prompt", async () => {
    const fixture = writeFixtureRecipe();
    cleanups.push(fixture.cleanup);
    const bus = new AgentMessageBus();
    const inbox = new AgentInbox(async () => {});
    bus.register({
      id: "agent-run-2",
      name: "counter-a",
      inbox,
      accepting: () => true,
    });

    const handle = await createIsolatedChildSession({
      recipe: resolveRecipe({ recipeDir: fixture.recipeDir }),
      agentName: "agent",
      cwd: fixture.workspaceDir,
      env: cleanEnv(),
      credentials: await credentials(),
      agentRunId: "agent-run-2",
      messages: { bus, id: "agent-run-2", inbox },
    });
    handles.push(handle);

    expect(handle.session.systemPrompt).toContain(
      "Your name is counter-a (run agent-run-2). Sign messages with your name; send_message's `to` is root or another run's name.",
    );
  });
});

describe("an agent wait with an inbox", () => {
  it("returns at once when its signal was aborted before it started", async () => {
    const run: AgentRunSummary = {
      agent_run_id: "r1",
      invocation_name: "explorer",
      agent_name: "explorer",
      label: "x",
      prompt: "p",
      status: "running",
      started_at: 0,
      last_activity_at: 0,
    };
    // Settles only when its signal aborts, as the root controller's wait does.
    const controller = {
      list: () => [run],
      get: () => run,
      wait: (_id: string, signal?: AbortSignal) =>
        new Promise<AgentRunSummary>((resolve, reject) => {
          if (signal?.aborted) reject(new Error("wait aborted"));
          signal?.addEventListener("abort", () =>
            reject(new Error("wait aborted")),
          );
          void resolve;
        }),
    } as unknown as AgentRunController;
    const tool = createAgentTool(controller, new Map([["explorer", {}]]), {
      inbox: new AgentInbox(async () => {}),
    });
    const aborted = AbortSignal.abort();

    const result = await tool.execute(
      "wait",
      { action: "wait", id: "r1" },
      aborted,
      undefined,
      undefined as never,
    );

    expect(result.content[0]).toEqual(
      expect.objectContaining({
        text: expect.stringContaining("Stopped waiting"),
      }),
    );
  });
});
