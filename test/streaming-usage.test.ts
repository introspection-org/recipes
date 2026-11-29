import { describe, expect, it } from "vitest";
import {
  applyStreamingEvent,
  liveUsage,
  type StreamingState,
} from "../src/child/streaming-usage.js";

const start = {
  type: "message_start",
  message: {
    role: "assistant",
    usage: {
      input: 10,
      output: 1,
      cacheRead: 1000,
      cacheWrite: 0,
      cost: { total: 0.05 },
    },
  },
};
const delta = (text: string, type = "text_delta") => ({
  type: "message_update",
  message: { role: "assistant" },
  assistantMessageEvent: { type, delta: text },
});
const end = {
  type: "message_end",
  message: {
    role: "assistant",
    usage: { output: 400, cost: { output: 0.02, total: 0.07 } },
  },
};

describe("a child message's usage while it streams", () => {
  it("counts the input at the start and estimates output from what streamed", () => {
    const state: StreamingState = {};
    expect(applyStreamingEvent(state, start)).toBe(true);
    applyStreamingEvent(state, delta("x".repeat(400)));
    applyStreamingEvent(state, delta("y".repeat(400), "toolcall_delta"));
    expect(liveUsage(undefined, [state])).toEqual({
      input: 10,
      output: 200,
      cacheRead: 1000,
      cacheWrite: 0,
      cost: 0.05,
    });
  });

  it("prices the estimate at the last completed rate, and drops it at the end", () => {
    const state: StreamingState = {};
    applyStreamingEvent(state, start);
    applyStreamingEvent(state, end);
    expect(liveUsage(undefined, [state])).toBeUndefined();
    expect(state.outputRate).toBeCloseTo(0.00005);

    applyStreamingEvent(state, start);
    applyStreamingEvent(state, delta("z".repeat(4000)));
    const completed = {
      input: 10,
      output: 400,
      cacheRead: 1000,
      cacheWrite: 0,
      cost: 0.07,
    };
    const live = liveUsage(completed, [state])!;
    expect(live.output).toBe(1400);
    expect(live.cost).toBeCloseTo(0.07 + 0.05 + 1000 * 0.00005);
  });

  it("takes usage a provider reports after the start", () => {
    const state: StreamingState = {};
    applyStreamingEvent(state, {
      type: "message_start",
      message: { role: "assistant", usage: { input: 0, output: 0 } },
    });
    applyStreamingEvent(state, {
      type: "message_update",
      message: {
        role: "assistant",
        usage: {
          input: 10,
          output: 0,
          cacheRead: 1000,
          cacheWrite: 0,
          cost: { total: 0.05 },
        },
      },
      assistantMessageEvent: { type: "text_delta", delta: "x".repeat(400) },
    });
    expect(liveUsage(undefined, [state])).toMatchObject({
      input: 10,
      output: 100,
      cacheRead: 1000,
      cost: 0.05,
    });
  });

  it("ignores another role's messages", () => {
    const state: StreamingState = {};
    applyStreamingEvent(state, {
      type: "message_start",
      message: { role: "user" },
    });
    expect(state.streaming).toBeUndefined();
  });

  it("counts reported output cost once, not again at the completed rate", () => {
    const state: StreamingState = {};
    applyStreamingEvent(state, start);
    applyStreamingEvent(state, {
      type: "message_end",
      message: {
        role: "assistant",
        usage: { output: 100, cost: { output: 1, total: 1.1 } },
      },
    });
    applyStreamingEvent(state, start);
    applyStreamingEvent(state, {
      type: "message_update",
      message: {
        role: "assistant",
        usage: {
          input: 10,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0.1, output: 1, total: 1.1 },
        },
      },
    });
    expect(liveUsage(undefined, [state])?.cost).toBeCloseTo(1.1);
  });
});
