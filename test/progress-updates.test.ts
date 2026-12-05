/** Every top-level agent is told to keep the person informed; subagent runs are not. */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRecipeChildAgentRunner } from "../src/child/agent.js";
import { createIsolatedChildSession } from "../src/child/session.js";
import { createRecipesExtension } from "../src/pi-extension.js";
import { PROGRESS_UPDATES } from "../src/progress-updates.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createAgentSession } from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function credentials(): Promise<InMemoryCredentialStore> {
  const store = new InMemoryCredentialStore();
  await store.modify("anthropic", async () => ({
    type: "api_key",
    key: "test-key",
  }));
  return store;
}

/** The system prompt Pi sends for a prompt, captured before the request goes out. */
async function sentPrompt(session: AgentSession): Promise<string> {
  let payload: unknown;
  session.agent.onPayload = async (next) => {
    payload = next;
    throw new Error("request captured");
  };
  await session.prompt("hello").catch(() => {});
  if (payload === undefined) throw new Error("Pi built no provider request");
  return JSON.stringify(payload);
}

/** A Recipe whose `agent` may start `helper`; with `replace`, its instructions replace the Recipe's prompt. */
function fixture(replace = false) {
  const written = writeFixtureRecipe({ subagents: ["helper"] });
  cleanups.push(written.cleanup);
  if (replace) {
    const path = join(written.recipeDir, "agents", "agent.yaml");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("mode: append", "mode: replace"),
    );
  }
  return {
    ...written,
    recipe: resolveRecipe({ recipeDir: written.recipeDir }),
  };
}

const rule = JSON.stringify(PROGRESS_UPDATES).slice(1, -1);

describe("progress updates in the session API", () => {
  it.each([false, true])(
    "tell a root session to keep the person informed (instructions replace the Recipe's: %s)",
    async (replace) => {
      const { recipe, workspaceDir } = fixture(replace);
      const handle = await createAgentSession({
        recipe,
        credentials: await credentials(),
        env: cleanEnv(),
        cwd: workspaceDir,
      });
      cleanups.push(() => handle.dispose());
      const prompt = await sentPrompt(handle.session);
      expect(prompt).toContain(rule);
      if (replace) expect(prompt).not.toContain("conformance fixture");
    },
  );

  it("leave them out of a subagent run's session", async () => {
    const { recipe, workspaceDir } = fixture();
    const child = await createIsolatedChildSession({
      recipe,
      agentName: "helper",
      cwd: workspaceDir,
      env: cleanEnv(),
      credentials: await credentials(),
    });
    cleanups.push(() => child.dispose());
    const prompt = await sentPrompt(child.session);
    expect(prompt).toContain("Subagent helper");
    expect(prompt).not.toContain(rule);
  });
});

describe("progress updates under pi --recipe", () => {
  it("tell the root agent to keep the person informed", async () => {
    const { recipeDir, workspaceDir } = fixture();
    const pi = createMockExtensionAPI();
    pi.flagValues.set("recipe", recipeDir);
    pi.flagValues.set("agent", "agent");
    createRecipesExtension({ env: cleanEnv() })(pi);
    const ctx = {
      cwd: workspaceDir,
      hasUI: false,
      ui: { notify: vi.fn(), setWidget: vi.fn() },
    } as any;
    const [result] = (await pi.emitExtensionEvent(
      {
        type: "before_agent_start",
        prompt: "hello",
        systemPrompt: "Default Pi prompt",
        systemPromptOptions: {},
      } as any,
      ctx,
    )) as Array<{ systemPrompt?: string }>;
    expect(result?.systemPrompt).toContain(
      `<progress_updates>\n${PROGRESS_UPDATES}\n</progress_updates>`,
    );
  });

  it("leave them out of a subagent run, started as the extension starts one", async () => {
    const { recipe, workspaceDir } = fixture();
    const runner = createRecipeChildAgentRunner({
      recipe,
      workspaceDir,
      agentName: "helper",
      env: cleanEnv(),
      credentials: await credentials(),
    });
    cleanups.push(() => runner.shutdown());
    await runner.start();
    const session = (runner as unknown as { session: AgentSession }).session;
    const prompt = await sentPrompt(session);
    expect(prompt).toContain("Subagent helper");
    expect(prompt).not.toContain(rule);
  });
});
