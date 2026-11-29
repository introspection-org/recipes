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
      inbox.flush(async () => {}),
      inbox.deliver(message("fourth", "steer")),
    ]);
    expect(sent).toEqual(["first", "second", "third", "fourth"]);
  });
});
