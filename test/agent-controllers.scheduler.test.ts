/**
 * The controllers under every order fast-check's scheduler picks: runs started
 * on one or two session slots, messages between them and root, resumes and
 * closes racing each other and the slots, and root waits, some on a run that
 * does not exist. It drives only APIs every revision since #603 has, so the
 * same property runs on the commits before each fix it guards.
 */

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentTool } from "../src/agents.js";
import { AgentInbox, AgentMessageBus } from "../src/child/messages.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { createInProcessRunController } from "../src/run-controller.js";
import type { RecipeSessionHandle } from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";
import { assertProperty, PROPERTY_TIMEOUT } from "./helpers/properties.js";

const RUNS = ["a", "b"] as const;
type Label = (typeof RUNS)[number];

type Step =
  | {
      kind: "send";
      from: Label | "root";
      to: Label | "root";
      deliver: "steer" | "followUp";
    }
  | { kind: "resume"; run: Label }
  | { kind: "close"; run: Label }
  | { kind: "wait"; run: Label | "missing" };

const sender = fc.constantFrom<Label | "root">("a", "b", "root");
const step: fc.Arbitrary<Step> = fc.oneof(
  fc
    .record({
      kind: fc.constant("send" as const),
      from: sender,
      to: sender,
      deliver: fc.constantFrom("steer" as const, "followUp" as const),
    })
    .filter((s) => s.from !== s.to),
  fc.record({
    kind: fc.constant("resume" as const),
    run: fc.constantFrom(...RUNS),
  }),
  fc.record({
    kind: fc.constant("close" as const),
    run: fc.constantFrom(...RUNS),
  }),
  fc.record({
    kind: fc.constant("wait" as const),
    run: fc.constantFrom<Label | "missing">("a", "b", "missing"),
  }),
);

/** The message texts in what an agent read, in the order it read them. */
const texts = (read: string) =>
  [...read.matchAll(/\bm(\d+)\b/g)].map((m) => Number(m[1]));

describe("the in-process controller under the scheduler", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  const INVARIANTS: Array<[string, string]> = [
    ["order", "reads every agent's messages in the order they were accepted"],
    ["twice", "delivers no message twice"],
    ["lost", "loses no message to root, a failed wait's included"],
    [
      "refused",
      "takes messages for a running run, a resumed one waiting for its slot included",
    ],
    [
      "turns",
      "runs one turn at a time per run, however many callers resume it",
    ],
    ["after-close", "starts no turn for a run once it has closed"],
    ["close", "marks a run closed before close yields"],
  ];

  for (const [only, title] of INVARIANTS)
    it(
      title,
      async () => {
        const fixture = writeFixtureRecipe({ subagents: ["helper"] });
        cleanups.push(fixture.cleanup);
        const recipe = resolveRecipe({ recipeDir: fixture.recipeDir });
        await assertProperty(
          `controllers-${only}`,
          fc.asyncProperty(
            fc.scheduler(),
            fc.constantFrom(1, 2),
            fc.array(step, { minLength: 2, maxLength: 7 }),
            async (s, concurrency, steps) => {
              const broken: string[] = [];
              const read = new Map<string, number[]>();
              const inTurn = new Map<string, number>();
              const closed = new Set<string>();
              const see = (who: string, text: string) =>
                read.set(who, [...(read.get(who) ?? []), ...texts(text)]);

              const bus = new AgentMessageBus();
              // Today's inbox hands a batch; an earlier one took one message and a `busy` callback.
              const handTo = async (handed: unknown) => {
                for (const message of Array.isArray(handed) ? handed : [handed])
                  see("root", (message as { text: string }).text);
              };
              const Inbox = AgentInbox as unknown as new (
                send: unknown,
                options: unknown,
              ) => AgentInbox;
              const rootInbox =
                "turnEnded" in AgentInbox.prototype
                  ? new Inbox(handTo, {})
                  : new Inbox(handTo, () => true);
              bus.register({
                id: "root",
                name: "root",
                inbox: rootInbox,
                accepting: () => true,
              });

              const controller = createInProcessRunController({
                recipe,
                cwd: fixture.workspaceDir,
                env: cleanEnv(),
                concurrency,
                messages: bus,
                sessionFactory: async () => {
                  let label: string | undefined;
                  return {
                    session: {
                      messages: [{ role: "assistant", content: "done" }],
                      async prompt(text: string) {
                        label ??= text.split("\n")[0]!.trim();
                        if (closed.has(label))
                          broken.push(
                            `after-close: a turn started for ${label} after it closed`,
                          );
                        const now = (inTurn.get(label) ?? 0) + 1;
                        inTurn.set(label, now);
                        if (now > 1)
                          broken.push(`turns: ${label} ran two turns at once`);
                        see(label, text);
                        await s.schedule(
                          Promise.resolve(),
                          `${label}'s turn ends`,
                        );
                        inTurn.set(label, (inTurn.get(label) ?? 1) - 1);
                      },
                      async steer(text: string) {
                        see(label ?? "?", text);
                      },
                      async followUp(text: string) {
                        see(label ?? "?", text);
                      },
                      pendingMessageCount: 0,
                      clearQueue: () => ({ steering: [], followUp: [] }),
                      abort: async () => {},
                    },
                    dispose: async () => {},
                  } as unknown as RecipeSessionHandle;
                },
              });
              const tool = createAgentTool(
                controller,
                new Map([["helper", {}]]),
                { inbox: rootInbox },
              );
              const ids = new Map<string, string>([["root", "root"]]);
              for (const label of RUNS)
                ids.set(
                  label,
                  (
                    await controller.start({
                      name: "helper",
                      prompt: label,
                      label,
                    })
                  ).agent_run_id,
                );

              const accepted = new Map<string, number[]>();
              let next = 0;
              const run = async (one: Step) => {
                switch (one.kind) {
                  case "send": {
                    const n = next++;
                    const target = ids.get(one.to)!;
                    const running =
                      one.to === "root" ||
                      controller.get(target)?.status === "running";
                    try {
                      await bus.send(
                        ids.get(one.from)!,
                        one.to,
                        `m${n}`,
                        one.deliver,
                      );
                      accepted.set(one.to, [
                        ...(accepted.get(one.to) ?? []),
                        n,
                      ]);
                    } catch (error) {
                      const refused =
                        error instanceof Error ? error.message : String(error);
                      if (
                        running &&
                        !closed.has(one.to) &&
                        /closed/.test(refused)
                      )
                        broken.push(
                          `refused: ${one.to}, running, refused m${n}: ${refused}`,
                        );
                    }
                    return;
                  }
                  case "resume":
                    await controller
                      .message(ids.get(one.run)!, one.run)
                      .catch(() => {});
                    return;
                  case "close": {
                    const closing = controller.close(ids.get(one.run)!);
                    if (controller.get(ids.get(one.run)!)?.status !== "closed")
                      broken.push(`close: ${one.run} still ran as close began`);
                    await closing.catch(() => {});
                    closed.add(one.run);
                    return;
                  }
                  case "wait": {
                    const id =
                      one.run === "missing"
                        ? "agent-run-404"
                        : ids.get(one.run)!;
                    const result = await tool.execute(
                      "w",
                      { action: "wait", id },
                      undefined,
                      undefined,
                      {} as never,
                    );
                    for (const part of result.content)
                      if (part.type === "text") see("root", part.text);
                    return;
                  }
                }
              };
              const running = steps.map((one) =>
                s
                  .schedule(Promise.resolve(), `${one.kind}`)
                  .then(() => run(one)),
              );
              await s.waitFor(Promise.all(running));
              await s.waitAll();

              for (const [who, got] of read) {
                const unique = new Set(got);
                if (unique.size !== got.length)
                  broken.push(`twice: ${who} read a message twice: [${got}]`);
                if (got.some((n, i) => i > 0 && got[i - 1]! > n))
                  broken.push(`order: ${who} read out of order: [${got}]`);
              }
              const held =
                (
                  rootInbox as unknown as { holding?: () => number }
                ).holding?.() ?? 0;
              const rootRead = new Set(read.get("root") ?? []);
              const unread = (accepted.get("root") ?? []).filter(
                (n) => !rootRead.has(n),
              );
              if (unread.length > held)
                broken.push(`lost: root lost [${unread}]`);
              expect(broken.filter((b) => b.startsWith(`${only}:`))).toEqual(
                [],
              );
            },
          ),
        );
      },
      PROPERTY_TIMEOUT,
    );
});
