/** A flush of held follow-ups and a new delivery reach the session in send order. */

import { describe, expect, it } from "vitest";
import {
  AgentInbox,
  renderAgentMessage,
  type AgentRunMessage,
} from "../src/child/messages.js";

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
    const wait = inbox.waitStarted(AbortSignal.abort());
    await wait.arrived;
    expect((await wait.end()).map(({ text }) => text)).toEqual(["held"]);
  });

  it("entered between turns with a message held ends at once", async () => {
    const inbox = new AgentInbox(async () => {}, { phase: "busy" });
    await inbox.turnEnded();
    await inbox.deliver(message("arrived as the turn ended", "steer"));
    const wait = inbox.waitStarted();
    await wait.arrived;
    expect((await wait.end()).map(({ text }) => text)).toEqual([
      "arrived as the turn ended",
    ]);
  });
});

describe("a turn's end", () => {
  it("takes back only the copy the session did not read when a sender repeats itself", async () => {
    const queue: string[] = [];
    const read: string[] = [];
    const inbox = new AgentInbox(async (batch) => {
      queue.push(...batch.map(renderAgentMessage));
    });
    inbox.attach({
      unread: () => queue.length > 0,
      takeBack: () => queue.splice(0),
    });
    await inbox.deliver(message("same", "steer"));
    await inbox.deliver(message("same", "steer"));
    read.push(queue.shift()!);
    expect((await inbox.turnEnded()).map(({ text }) => text)).toEqual(["same"]);
  });
});

describe("a run's first turn", () => {
  it("opens with what its session was handed before it, then what was held", async () => {
    const queue: string[] = [];
    const inbox = new AgentInbox(
      async (batch) => {
        queue.push(...batch.map(renderAgentMessage));
      },
      { phase: "starting" },
    );
    inbox.attach({
      unread: () => queue.length > 0,
      takeBack: () => queue.splice(0),
    });
    await inbox.started();
    await inbox.deliver(message("older", "steer"));
    await inbox.deliver(message("newer", "followUp"));
    expect((await inbox.turnStarted()).map(({ text }) => text)).toEqual([
      "older",
      "newer",
    ]);
    expect(queue).toEqual([]);
  });
});
