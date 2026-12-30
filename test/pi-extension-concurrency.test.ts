/** The session's subagent limit: runs beyond it wait in a queue and start as slots free. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRecipesExtension } from "../src/pi-extension.js";
import {
  createMockExtensionAPI,
  type MockExtensionAPI,
} from "./helpers/mock-extension.js";

function extensionContext(cwd: string) {
  return {
    cwd,
    hasUI: true,
    ui: { notify: vi.fn(), setWidget: vi.fn() },
    modelRegistry: {
      find: vi.fn((provider: string, id: string) => ({ provider, id })),
    },
  } as any;
}

function writeRecipe(root: string, maxConcurrency?: number) {
  const recipeDir = join(root, "recipe");
  mkdirSync(join(recipeDir, "defs"), { recursive: true });
  writeFileSync(
    join(recipeDir, "package.json"),
    `${JSON.stringify(
      {
        name: "demo",
        version: "1.0.0",
        pi: { agents: ["defs/*.yaml"] },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(recipeDir, "SYSTEM.md"), "Base recipe prompt");
  writeFileSync(
    join(recipeDir, "defs", "main.yaml"),
    [
      "name: main",
      "model:",
      "  name: openai/gpt-4.1",
      "  thinking_level: low",
      "tools:",
      "  - read",
      "skills: []",
      "subagents:",
      "  - explorer",
      ...(maxConcurrency
        ? ["session:", `  max_concurrency: ${maxConcurrency}`]
        : []),
      "system_instructions:",
      "  mode: append",
      "  content: Agent-specific prompt",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(recipeDir, "defs", "explorer.yaml"),
    [
      "name: explorer",
      "model:",
      "  name: openai/gpt-4.1",
      "  thinking_level: low",
      "tools: []",
      "skills: []",
      "subagents: []",
      "system_instructions:",
      "  mode: append",
      "  content: Explorer prompt",
      "",
    ].join("\n"),
  );
  return recipeDir;
}

/** One runner per run, each finishing when the test says. */
function runners() {
  const started: number[] = [];
  const prompts: string[] = [];
  const options: any[] = [];
  const finishers: Array<() => void> = [];
  let created = 0;
  const createChildAgentRunner = vi.fn((opts: any) => {
    const index = created++;
    options[index] = opts;
    let finish!: () => void;
    const done = new Promise<string>((resolve) => {
      finish = () => resolve(`run ${index} done`);
    });
    finishers[index] = finish;
    return {
      async start() {
        started.push(index);
      },
      async prompt(text: string) {
        prompts[index] = text;
        return await done;
      },
      async steer() {},
      async cancel() {
        finish();
      },
      async shutdown() {},
    };
  });
  return {
    createChildAgentRunner,
    started,
    prompts,
    options,
    finish: (i: number) => finishers[i]!(),
  };
}

async function startSession(
  createChildAgentRunner: (opts?: any) => any,
  root: string,
  subagentConcurrency?: number,
  maxConcurrency?: number,
): Promise<{ pi: MockExtensionAPI; ctx: any }> {
  const recipeDir = writeRecipe(root, maxConcurrency);
  const projectDir = join(root, "project");
  mkdirSync(projectDir, { recursive: true });
  const pi = createMockExtensionAPI();
  pi.flagValues.set("recipe", recipeDir);
  pi.flagValues.set("agent", "main");
  const ctx = extensionContext(projectDir);
  createRecipesExtension({
    createChildAgentRunner: createChildAgentRunner as any,
    ...(subagentConcurrency !== undefined ? { subagentConcurrency } : {}),
  })(pi);
  await pi.emitExtensionEvent(
    { type: "session_start", reason: "startup" } as any,
    ctx,
  );
  return { pi, ctx };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function startRuns(pi: MockExtensionAPI, ctx: any, count: number) {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const started = await pi.tools
      .get("agent")!
      .execute(
        `call-${i}`,
        { name: "explorer", prompt: "go", label: `row-${i}` },
        undefined,
        undefined,
        ctx,
      );
    ids.push(started?.details?.agent?.agent_run_id as string);
  }
  await settle();
  return ids;
}

describe("subagent concurrency", () => {
  it("runs at most the limit at once and starts a queued run as one ends", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-concurrency-"));
    try {
      const fleet = runners();
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
        4,
      );
      const ids = await startRuns(pi, ctx, 6);
      expect(fleet.started).toEqual([0, 1, 2, 3]);

      const status = await pi.tools
        .get("agent")!
        .execute(
          "s",
          { action: "status", id: ids[5] },
          undefined,
          undefined,
          ctx,
        );
      expect(status?.details?.agent?.queued).toBe(true);

      fleet.finish(0);
      await settle();
      expect(fleet.started).toEqual([0, 1, 2, 3, 4]);

      // The widget redraws once a second.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const panel = ctx.ui.setWidget.mock.calls.at(-1)?.[1];
      const widget: string[] =
        typeof panel === "function" ? panel().render(1000) : panel;
      expect(widget.some((line) => line.includes("(row-5) · queued"))).toBe(
        true,
      );
      for (const i of [1, 2, 3, 4, 5]) fleet.finish(i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds a message for a queued run and gives it the message with its first prompt", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-concurrency-"));
    try {
      const fleet = runners();
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
        1,
      );
      await startRuns(pi, ctx, 2);
      const { bus, id } = fleet.options[0].messages;
      await bus.send(id, "row-1", "start with the hard part");
      await pi.tools.get("agent")!.execute(
        "m",
        {
          action: "message",
          id: fleet.options[1].messages.id,
          message: "and log it",
        },
        undefined,
        undefined,
        ctx,
      );
      expect(fleet.started).toEqual([0]);
      fleet.finish(0);
      await settle();
      expect(fleet.started).toEqual([0, 1]);
      expect(fleet.prompts[1]).toContain("start with the hard part");
      expect(fleet.prompts[1]).toContain("and log it");
      fleet.finish(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("takes a closed queued run out of the queue without starting it", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-recipe-concurrency-"));
    try {
      const fleet = runners();
      const { pi, ctx } = await startSession(
        fleet.createChildAgentRunner,
        root,
        1,
      );
      const ids = await startRuns(pi, ctx, 3);
      await pi.tools
        .get("agent")!
        .execute(
          "c",
          { action: "close", id: ids[1] },
          undefined,
          undefined,
          ctx,
        );
      fleet.finish(0);
      await settle();
      expect(fleet.started).toEqual([0, 2]);
      fleet.finish(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { agent: 10, host: undefined, atOnce: 10 },
    { agent: undefined, host: undefined, atOnce: 4 },
    { agent: 2, host: undefined, atOnce: 2 },
    { agent: 10, host: 3, atOnce: 3 },
  ])(
    "runs $atOnce at once when the agent allows $agent and the host sets $host",
    async ({ agent, host, atOnce }) => {
      const root = mkdtempSync(join(tmpdir(), "pi-recipe-concurrency-"));
      try {
        const fleet = runners();
        const { pi, ctx } = await startSession(
          fleet.createChildAgentRunner,
          root,
          host,
          agent,
        );
        const started = await pi.tools.get("agent")!.execute(
          "batch",
          {
            action: "batch",
            name: "explorer",
            input: Array.from({ length: 11 }, (_, i) => ({
              custom_id: `row-${i}`,
              prompt: "go",
            })),
            concurrency: 11,
          },
          undefined,
          undefined,
          ctx,
        );
        await vi.waitFor(() => expect(fleet.started).toHaveLength(atOnce));
        await settle();
        expect(fleet.started).toHaveLength(atOnce);
        for (let i = 0; i < 11; i++) {
          await vi.waitFor(() => expect(fleet.started).toContain(i));
          fleet.finish(i);
        }
        // Its last results are written before the folder goes.
        await pi.tools
          .get("agent")!
          .execute(
            "wait",
            { action: "wait", id: started?.details?.batch?.batch_id },
            undefined,
            undefined,
            ctx,
          );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
