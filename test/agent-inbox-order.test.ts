/** A flush of held follow-ups and a new delivery reach the session in send order. */

import { describe, expect, it } from "vitest";
import { AgentInbox, type AgentRunMessage } from "../src/child/messages.js";

const message = (
  text: string,
  deliver: AgentRunMessage["deliver"],
): AgentRunMessage => ({ from: "a", fromId: "agent-run-1", text, deliver });

describe("an inbox flush", () => {
  it("is not overtaken by a delivery sent after it", async () => {
    const sent: string[] = [];
    const inbox = new AgentInbox(async (batch) => {
      for (const { text } of batch) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        sent.push(text);
      }
    });
    for (const text of ["first", "second", "third"])
      await inbox.deliver(message(text, "followUp"));
    await inbox.turnEnded();
    await Promise.all([
      inbox.flush(),
      inbox.deliver(message("fourth", "steer")),
    ]);
    expect(sent).toEqual(["first", "second", "third", "fourth"]);
  });
});

describe("a wait", () => {
  it("whose signal has already aborted still ends with what is held", async () => {
    const inbox = new AgentInbox(async () => {}, { phase: "busy" });
    await inbox.deliver(message("held", "followUp"));
    await inbox.waitStarted(AbortSignal.abort());
    expect((await inbox.waitEnded()).map(({ text }) => text)).toEqual(["held"]);
  });

  it("entered between turns with a message held ends at once", async () => {
    const inbox = new AgentInbox(async () => {}, { phase: "busy" });
    await inbox.turnEnded();
    await inbox.deliver(message("arrived as the turn ended", "steer"));
    await inbox.waitStarted();
    expect((await inbox.waitEnded()).map(({ text }) => text)).toEqual([
      "arrived as the turn ended",
    ]);
  });
});
