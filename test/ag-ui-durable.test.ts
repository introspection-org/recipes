/**
 * The AG-UI source over a durable conversation: a run is read from the
 * conversation's watched views, joined by its run id while it is in flight,
 * and read back whole once it has finished.
 */

import type { AGUIEvent, RunAgentInput } from "@ag-ui/core";
import { describe, expect, it } from "vitest";
import {
  createDurableAgUiAgent,
  DurableRunReporter,
  serveAgUi,
  type DurableConversationLike,
} from "../src/ag-ui/index.js";

type View = Record<string, unknown>;

const userEntry = (id: number, content: string) => ({
  id,
  kind: "pi.user",
  model: [{ role: "user", content }],
});

const assistantEntry = (id: number, byTaskId: number, content: unknown[]) => ({
  id,
  kind: "pi.assistant",
  byTaskId,
  model: [{ role: "assistant", content }],
});

const toolResultEntry = (id: number, toolCallId: string, result: string) => ({
  id,
  kind: "pi.tool-result",
  model: [
    {
      role: "toolResult",
      toolCallId,
      content: [{ type: "text", text: result }],
    },
  ],
});

const view = (entries: unknown[], live: View = {}): View => ({
  entries,
  docs: { "pi.live": live },
});

const partial = (taskId: number, content: unknown[]): View => ({
  run: { taskId, inputs: [8], first: 7 },
  generation: { message: { role: "assistant", content } },
});

const toolCall = { type: "toolCall", id: "call-1", name: "weather" };
const asked = assistantEntry(11, 9, [
  { type: "text", text: "Checking." },
  { ...toolCall, arguments: { city: "Paris" } },
]);
const answered = assistantEntry(15, 14, [{ type: "text", text: "Sunny." }]);

/** One run as a watch reports it: a streamed reply, a tool call, its result, the answer. */
const RUN_VIEWS: View[] = [
  view([userEntry(7, "weather?")], {
    run: { taskId: 9, inputs: [8], first: 7 },
  }),
  view(
    [userEntry(7, "weather?")],
    partial(9, [{ type: "text", text: "Check" }]),
  ),
  view(
    [userEntry(7, "weather?")],
    partial(9, [{ type: "text", text: "Checking." }]),
  ),
  view([userEntry(7, "weather?"), asked], {
    run: { taskId: 9, inputs: [8], first: 7 },
    tools: [{ callId: "call-1", name: "weather", output: "looking up\n" }],
  }),
  view(
    [userEntry(7, "weather?"), asked, toolResultEntry(13, "call-1", "Sunny")],
    {
      run: { taskId: 14, inputs: [8], first: 7 },
    },
  ),
  view(
    [userEntry(7, "weather?"), asked, toolResultEntry(13, "call-1", "Sunny")],
    partial(14, [{ type: "text", text: "Sun" }]),
  ),
  view([
    userEntry(7, "weather?"),
    asked,
    toolResultEntry(13, "call-1", "Sunny"),
    answered,
  ]),
];

const types = (events: AGUIEvent[]) => events.map((event) => event.type);

function runInput(overrides: Partial<RunAgentInput> = {}): RunAgentInput {
  return {
    threadId: "thread-1",
    runId: "run-1",
    messages: [{ id: "m1", role: "user", content: "weather?" }],
    tools: [],
    context: [],
    ...overrides,
  };
}

/** A conversation that starts at `initial` and plays `views` once a turn is submitted. */
function fakeConversation(options: {
  initial: View;
  views?: View[];
  outcome?: Record<string, unknown>;
  hold?: boolean;
}) {
  const state = {
    submitted: [] as { content: string; requestId: string }[],
    aborted: false,
    stopped: false,
    release: (): void => {},
  };
  const conversation: DurableConversationLike = {
    async watch() {
      let current = options.initial;
      let listener: ((call: unknown) => Promise<void>) | null = null;
      conversationPlay = async () => {
        for (const next of options.views ?? []) {
          current = next;
          // The newer harness tags a call with its kind; the reporter also takes a bare view.
          await listener?.({ kind: "value", value: next, ops: [] });
        }
      };
      return {
        get value() {
          return current;
        },
        start(next) {
          listener = next;
        },
        async stop() {
          state.stopped = true;
        },
      };
    },
    async submit(input) {
      state.submitted.push({
        content: input.content,
        requestId: input.requestId,
      });
      return {
        id: 8,
        async wait() {
          await conversationPlay();
          if (options.hold) {
            await new Promise<void>((resolve) => {
              state.release = resolve;
            });
          }
          return options.outcome ?? { status: "done", entry: 7, answer: 15 };
        },
      };
    },
    async abort() {
      state.aborted = true;
    },
  };
  let conversationPlay = async (): Promise<void> => {};
  return { conversation, state };
}

async function collect(
  conversation: DurableConversationLike,
  input = runInput(),
): Promise<AGUIEvent[]> {
  const agent = createDurableAgUiAgent(conversation, { context: null });
  const events: AGUIEvent[] = [];
  for await (const event of agent.run(input, new AbortController().signal)) {
    events.push(event);
  }
  return events;
}

describe("DurableRunReporter", () => {
  it("reports each view's difference: text as it grows, a tool call whole, its result", () => {
    const reporter = new DurableRunReporter("run-1", 7);
    const events = RUN_VIEWS.flatMap((next) => reporter.report(next));
    expect(types(events)).toEqual([
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "ACTIVITY_SNAPSHOT",
      "TOOL_CALL_RESULT",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
    ]);
    const deltas = events.flatMap((event) =>
      event.type === "TEXT_MESSAGE_CONTENT" ? [event.delta] : [],
    );
    expect(deltas).toEqual(["Check", "ing.", "Sun", "ny."]);
    expect(events[4]).toEqual({
      type: "TOOL_CALL_START",
      toolCallId: "call-1",
      toolCallName: "weather",
      parentMessageId: "run-1:9:text:0",
    });
    expect(events[8]).toMatchObject({ toolCallId: "call-1", content: "Sunny" });
    expect(reporter.reported).toBe(true);
  });

  it("reports nothing twice, and nothing at or before the entry it starts after", () => {
    const reporter = new DurableRunReporter("run-1", 7);
    const final = RUN_VIEWS.at(-1);
    expect(reporter.report(final).length).toBeGreaterThan(0);
    expect(reporter.report(final)).toEqual([]);
    expect(new DurableRunReporter("run-2", 15).report(final)).toEqual([]);
  });

  it("closes a reply the run left open", () => {
    const reporter = new DurableRunReporter("run-1", 7);
    reporter.report(RUN_VIEWS[1]);
    expect(types(reporter.finish())).toEqual(["TEXT_MESSAGE_END"]);
  });
});

describe("createDurableAgUiAgent", () => {
  it("submits the new user text under the run id and streams the run", async () => {
    const { conversation, state } = fakeConversation({
      initial: view([
        userEntry(3, "earlier"),
        assistantEntry(5, 4, [{ type: "text", text: "Earlier answer." }]),
      ]),
      views: RUN_VIEWS,
    });
    // Entry ids only grow, so the earlier turn's entries sit below this run's.
    const events = await collect(conversation);
    expect(state.submitted).toEqual([
      { content: "weather?", requestId: "run-1" },
    ]);
    expect(types(events).filter((type) => type.endsWith("_START"))).toEqual([
      "TEXT_MESSAGE_START",
      "TOOL_CALL_START",
      "TEXT_MESSAGE_START",
    ]);
    expect(state.stopped).toBe(true);
  });

  it("reads a run it joins in flight from that run's start", async () => {
    // A retried request: the run is already past its tool call when the watch attaches.
    const { conversation } = fakeConversation({
      initial: RUN_VIEWS[4],
      views: RUN_VIEWS.slice(5),
    });
    const events = await collect(conversation);
    expect(types(events)).toEqual([
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
    ]);
  });

  it("reads a finished run back whole, and no later run with it", async () => {
    const later = assistantEntry(21, 20, [{ type: "text", text: "Later." }]);
    const { conversation } = fakeConversation({
      initial: view([...(RUN_VIEWS.at(-1)?.entries as unknown[]), later]),
    });
    const events = await collect(conversation);
    const deltas = events.flatMap((event) =>
      event.type === "TEXT_MESSAGE_CONTENT" ? [event.delta] : [],
    );
    expect(deltas).toEqual(["Checking.", "Sunny."]);
    expect(types(events)).toContain("TOOL_CALL_RESULT");
  });

  it("reads a finished run back while the conversation runs a later one", async () => {
    // The retried run settled long ago; another submission's reply is streaming.
    const laterRun = {
      run: { taskId: 30, inputs: [22], first: 21 },
      generation: {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Other" }],
        },
      },
    };
    const { conversation } = fakeConversation({
      initial: view(
        [...(RUN_VIEWS.at(-1)?.entries as unknown[]), userEntry(21, "next")],
        laterRun,
      ),
    });
    const events = await collect(conversation);
    const deltas = events.flatMap((event) =>
      event.type === "TEXT_MESSAGE_CONTENT" ? [event.delta] : [],
    );
    expect(deltas).toEqual(["Checking.", "Sunny."]);
  });

  it("starts after the entries of a run it waited behind", async () => {
    const other = assistantEntry(5, 4, [{ type: "text", text: "Other run." }]);
    const otherRun = { run: { taskId: 4, inputs: [2], first: 1 } };
    const { conversation } = fakeConversation({
      initial: view([userEntry(1, "first")], otherRun),
      views: [
        view([userEntry(1, "first"), other], otherRun),
        ...RUN_VIEWS.map((next) => ({
          ...next,
          entries: [
            userEntry(1, "first"),
            other,
            ...(next.entries as unknown[]),
          ],
        })),
      ],
    });
    const events = await collect(conversation);
    const deltas = events.flatMap((event) =>
      event.type === "TEXT_MESSAGE_CONTENT" ? [event.delta] : [],
    );
    expect(deltas).toEqual(["Check", "ing.", "Sun", "ny."]);
  });

  it("ends in RUN_ERROR when the run goes unanswered", async () => {
    const { conversation } = fakeConversation({
      initial: view([]),
      outcome: { status: "unanswered", reason: "turn_limit" },
    });
    const response = await serveAgUi(
      createDurableAgUiAgent(conversation, { context: null }),
      new Request("http://agent.test/", {
        method: "POST",
        body: JSON.stringify(runInput()),
      }),
    );
    const frames = (await response.text()).split("\n\n").filter(Boolean);
    expect(JSON.parse(frames.at(-1)?.slice("data: ".length) ?? "{}")).toEqual({
      type: "RUN_ERROR",
      message: "turn_limit",
      code: "unanswered",
    });
  });

  it("says why the run went unanswered when the harness recorded it", async () => {
    const { conversation } = fakeConversation({
      initial: view([]),
      outcome: {
        status: "unanswered",
        reason: "model_error",
        detail: "401 Unauthorized",
      },
    });
    const response = await serveAgUi(
      createDurableAgUiAgent(conversation, { context: null }),
      new Request("http://agent.test/", {
        method: "POST",
        body: JSON.stringify(runInput()),
      }),
    );
    const frames = (await response.text()).split("\n\n").filter(Boolean);
    expect(JSON.parse(frames.at(-1)?.slice("data: ".length) ?? "{}")).toEqual({
      type: "RUN_ERROR",
      message: "model_error: 401 Unauthorized",
      code: "unanswered",
    });
  });

  it.each([
    ["empty_input", runInput({ messages: [] })],
    [
      "unsupported_input",
      runInput({ resume: [{ interruptId: "i1", status: "resolved" }] }),
    ],
  ] as const)(
    "refuses a run with code %s before submitting",
    async (code, input) => {
      const { conversation, state } = fakeConversation({ initial: view([]) });
      await expect(collect(conversation, input)).rejects.toMatchObject({
        code,
      });
      expect(state.submitted).toEqual([]);
    },
  );

  it.each([
    ["detach", false],
    ["abort", true],
  ] as const)(
    "on a closed connection, %s leaves the run aborted=%s",
    async (onDisconnect, aborted) => {
      const { conversation, state } = fakeConversation({
        initial: view([]),
        hold: true,
      });
      const agent = createDurableAgUiAgent(conversation, {
        context: null,
        onDisconnect,
      });
      const controller = new AbortController();
      const run = (async () => {
        for await (const event of agent.run(runInput(), controller.signal)) {
          void event;
        }
      })();
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      await run;
      expect(state.aborted).toBe(aborted);
      expect(state.stopped).toBe(true);
      state.release();
    },
  );

  it("starts no run for a client that left before the turn was submitted", async () => {
    const { conversation, state } = fakeConversation({ initial: view([]) });
    const controller = new AbortController();
    const agent = createDurableAgUiAgent(conversation, {
      context: null,
      onDisconnect: "abort",
      // The connection closes while the host arms its wake-up.
      beforeSubmit: async () => controller.abort(),
    });
    for await (const event of agent.run(runInput(), controller.signal)) {
      void event;
    }
    expect(state.submitted).toEqual([]);
    // Nothing of this run exists yet, and the conversation may be running another.
    expect(state.aborted).toBe(false);
    expect(state.stopped).toBe(true);
  });

  it.each([
    [
      "a queued turn is withdrawn and the conversation left alone",
      "aborted",
      false,
    ],
    [
      "a turn already running takes the conversation with it",
      "already_placed",
      true,
    ],
  ] as const)(
    "on a disconnect during submission, %s",
    async (_name, withdrawal, conversationAborted) => {
      const calls: string[] = [];
      const controller = new AbortController();
      const conversation: DurableConversationLike = {
        async watch() {
          return { value: view([]), start() {}, async stop() {} };
        },
        async submit() {
          calls.push("submit");
          // The connection closes while the submission is still being stored.
          controller.abort();
          return {
            id: 8,
            wait: () => new Promise(() => {}),
            async abort() {
              calls.push("withdraw");
              return withdrawal;
            },
          };
        },
        async abort() {
          calls.push("abort conversation");
        },
      };
      const agent = createDurableAgUiAgent(conversation, {
        context: null,
        onDisconnect: "abort",
      });
      for await (const event of agent.run(runInput(), controller.signal)) {
        void event;
      }
      expect(calls).toEqual([
        "submit",
        "withdraw",
        ...(conversationAborted ? ["abort conversation"] : []),
      ]);
    },
  );

  it("ends only once the stop a disconnect started has finished, and reports its failure", async () => {
    const calls: string[] = [];
    let failStop = false;
    const conversation: DurableConversationLike = {
      async watch() {
        return {
          value: view([]),
          start() {},
          async stop() {
            calls.push("watch stopped");
          },
        };
      },
      async submit() {
        return {
          id: 8,
          wait: () => new Promise(() => {}),
          async abort() {
            calls.push("withdraw started");
            // A stop that takes a while: the run must not end before it does.
            await new Promise((resolve) => setTimeout(resolve, 20));
            calls.push("withdraw finished");
            if (failStop) throw new Error("storage lost");
            return "aborted";
          },
        };
      },
      async abort() {},
    };
    const run = async (): Promise<string> => {
      const controller = new AbortController();
      const agent = createDurableAgUiAgent(conversation, {
        context: null,
        onDisconnect: "abort",
      });
      setTimeout(() => controller.abort(), 5);
      try {
        for await (const event of agent.run(runInput(), controller.signal)) {
          void event;
        }
        return "ended";
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(await run()).toBe("ended");
    expect(calls).toEqual([
      "withdraw started",
      "withdraw finished",
      "watch stopped",
    ]);
    failStop = true;
    expect(await run()).toBe("storage lost");
  });

  it("still submits for a client that left early when a disconnect only detaches", async () => {
    const { conversation, state } = fakeConversation({ initial: view([]) });
    const controller = new AbortController();
    controller.abort();
    const agent = createDurableAgUiAgent(conversation, { context: null });
    for await (const event of agent.run(runInput(), controller.signal)) {
      void event;
    }
    expect(state.submitted).toHaveLength(1);
    expect(state.aborted).toBe(false);
  });

  it("arms the host's wake-up before the turn is submitted", async () => {
    const order: string[] = [];
    const { conversation, state } = fakeConversation({ initial: view([]) });
    const agent = createDurableAgUiAgent(conversation, {
      context: null,
      beforeSubmit: async () => {
        order.push(`armed with ${state.submitted.length} submitted`);
      },
    });
    for await (const event of agent.run(
      runInput(),
      new AbortController().signal,
    )) {
      void event;
    }
    expect(order).toEqual(["armed with 0 submitted"]);
  });
});
