/**
 * What the agent runtime's spec assumes of Pi (A1-A8 in specs/agents/runtime.qnt),
 * checked against a real Pi session, so a Pi upgrade that changes them fails here.
 */

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { RecipeSessionHandle } from "../src/session.js";
import { writeFixtureRecipe } from "../src/test-utils.js";
import { openRecipeSession } from "./helpers/mcp-session.js";

type Context = { messages: readonly unknown[] };

/** The model's view, in order: each user message's text and each tool result as "(tool result)". */
function view(context: Context): string[] {
  return context.messages.flatMap((entry) => {
    const message = entry as { role?: string; content?: unknown };
    if (message.role === "toolResult") return ["(tool result)"];
    if (message.role !== "user" && message.role !== "custom") return [];
    const content = message.content;
    if (typeof content === "string") return [content];
    return Array.isArray(content)
      ? [content.map((part: { text?: string }) => part.text ?? "").join("")]
      : [];
  });
}

describe("Pi's session, as the spec assumes it", () => {
  const handles: RecipeSessionHandle[] = [];
  const cleanups: Array<() => void> = [];
  afterEach(async () => {
    for (const handle of handles.splice(0))
      await handle.dispose().catch(() => {});
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function open(
    responses: Array<
      (context: Context) => ReturnType<typeof fauxAssistantMessage>
    >,
  ) {
    const fixture = writeFixtureRecipe({ tools: ["read"] });
    cleanups.push(fixture.cleanup);
    const handle = await openRecipeSession({
      ...fixture,
      bindings: [],
      responses,
    });
    handles.push(handle);
    return handle;
  }

  it("A4, A5: a steer queued during agent_end, while Pi still streams, gets a fresh run before prompt resolves", async () => {
    const seen: string[][] = [];
    const respond = (context: Context) => {
      seen.push(view(context));
      return fauxAssistantMessage("done");
    };
    const handle = await open([respond, respond]);
    let streamingAtEnd: boolean | undefined;
    const unsubscribe = handle.session.subscribe((event) => {
      if (event.type !== "agent_end" || streamingAtEnd !== undefined) return;
      streamingAtEnd = handle.session.isStreaming;
      void handle.session.steer("late");
    });
    await handle.session.prompt("first");
    unsubscribe();
    expect(streamingAtEnd).toBe(true);
    expect(seen).toEqual([["first"], ["first", "late"]]);
    expect(handle.session.pendingMessageCount).toBe(0);
  });

  it("A1, A2, A6: a steer queued once the session settled waits, unread, for the next prompt, which reads it after its own", async () => {
    const seen: string[][] = [];
    const respond = (context: Context) => {
      seen.push(view(context));
      return fauxAssistantMessage("done");
    };
    const handle = await open([respond, respond, respond]);
    await handle.session.prompt("first");
    await handle.session.steer("late");
    expect(seen).toHaveLength(1);
    expect(handle.session.getSteeringMessages()).toEqual(["late"]);
    await handle.session.prompt("second");
    const last = seen.at(-1)!;
    expect(last.indexOf("late")).toBeGreaterThan(last.indexOf("second"));
    await handle.session.steer("again");
    expect(handle.session.clearQueue().steering).toEqual(["again"]);
    expect(handle.session.pendingMessageCount).toBe(0);
  });

  it("A3: a steer sent during a tool call is read after its result, before the next model call", async () => {
    const seen: string[][] = [];
    // The scripted model steers its own session, which exists only once open resolves.
    const opened: { handle?: RecipeSessionHandle } = {};
    const handleReady = open([
      (context) => {
        seen.push(view(context));
        void opened.handle!.session.steer("mid");
        return fauxAssistantMessage([
          fauxToolCall("read", { path: "missing.txt" }),
        ]);
      },
      (context) => {
        seen.push(view(context));
        return fauxAssistantMessage("done");
      },
    ]);
    const handle = (opened.handle = await handleReady);
    await handle.session.prompt("go");
    const second = seen[1]!;
    expect(second.indexOf("mid")).toBeGreaterThan(
      second.indexOf("(tool result)"),
    );
  });

  it("A8: an extension message steered into a streaming session is announced by message_end as it is read", async () => {
    const opened: { handle?: RecipeSessionHandle } = {};
    const ready = open([
      () => {
        void opened.handle!.session.sendCustomMessage(
          {
            customType: "agent_run_message",
            content: "mid",
            display: false,
            details: { text: "mid" },
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
        return fauxAssistantMessage([
          fauxToolCall("read", { path: "missing.txt" }),
        ]);
      },
      () => fauxAssistantMessage("done"),
    ]);
    const handle = (opened.handle = await ready);
    const announced: unknown[] = [];
    const unsubscribe = handle.session.subscribe((event) => {
      if (event.type !== "message_end") return;
      const message = event.message as {
        customType?: string;
        details?: unknown;
      };
      if (message.customType === "agent_run_message")
        announced.push(message.details);
    });
    await handle.session.prompt("go");
    unsubscribe();
    expect(announced).toEqual([{ text: "mid" }]);
  });

  it("A7: sendMessage with triggerTurn starts a turn on an idle session", async () => {
    const seen: string[][] = [];
    const handle = await open([
      (context) => {
        seen.push(view(context));
        return fauxAssistantMessage("done");
      },
    ]);
    await handle.session.sendCustomMessage(
      { customType: "agent_run_message", content: "wake up", display: false },
      { triggerTurn: true },
    );
    await handle.session.agent.waitForIdle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("wake up");
  });
});
