/**
 * The AG-UI adapter: one `RunAgentInput` in, a stock client's event stream
 * out, whether the events come from a hand-written source or a Pi session.
 */

import { EventType, type AGUIEvent, type RunAgentInput } from "@ag-ui/core";
import { describe, expect, it, vi } from "vitest";
import {
  AgUiRunError,
  AgUiRunTranslator,
  createSessionAgUiAgent,
  parseRunAgentInput,
  readAgUiTurn,
  serveAgUi,
  type AgUiAgent,
  type AgUiPiSession,
  type PiSessionEventLike,
} from "../src/ag-ui/index.js";

const user = (id: string, content: string) =>
  ({ id, role: "user", content }) as const;
const assistant = (id: string, content: string) =>
  ({ id, role: "assistant", content }) as const;

function runInput(overrides: Partial<RunAgentInput> = {}): RunAgentInput {
  return {
    threadId: "thread-1",
    runId: "run-1",
    messages: [user("m1", "hello")],
    tools: [],
    context: [],
    ...overrides,
  };
}

function post(body: unknown): Request {
  return new Request("http://agent.test/ag-ui", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function readEvents(response: Response): Promise<AGUIEvent[]> {
  const frames = (await response.text()).split("\n\n").filter(Boolean);
  return frames.map((frame) => {
    expect(frame.startsWith("data: ")).toBe(true);
    return JSON.parse(frame.slice("data: ".length)) as AGUIEvent;
  });
}

const types = (events: AGUIEvent[]) => events.map((event) => event.type);

function agentOf(
  run: (input: RunAgentInput, signal: AbortSignal) => AsyncIterable<AGUIEvent>,
): AgUiAgent {
  return { run };
}

/** A source that yields nothing: it only settles, by returning or throwing. */
function silentAgent(
  settle: (input: RunAgentInput, signal: AbortSignal) => Promise<void>,
): AgUiAgent {
  return {
    run: (input, signal) => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await settle(input, signal);
          return { done: true, value: undefined };
        },
      }),
    }),
  };
}

const textDelta = (delta: string): PiSessionEventLike => ({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta },
});

describe("parseRunAgentInput", () => {
  it("accepts a minimal run and fills the lists a client may omit", () => {
    const parsed = parseRunAgentInput({ threadId: "t", runId: "r" });
    expect(parsed).toEqual({
      ok: true,
      input: {
        threadId: "t",
        runId: "r",
        messages: [],
        tools: [],
        context: [],
      },
    });
  });

  it.each([
    [null, "body must be an object"],
    [{ runId: "r" }, "threadId must be a nonempty string"],
    [{ threadId: "t", runId: "" }, "runId must be a nonempty string"],
    [
      { threadId: "t", runId: "r", messages: ["hi"] },
      "messages must be AG-UI messages",
    ],
    [{ threadId: "t", runId: "r", resume: {} }, "resume must be an array"],
  ])("refuses %j", (body, error) => {
    expect(parseRunAgentInput(body)).toEqual({ ok: false, error });
  });
});

describe("readAgUiTurn", () => {
  it("reads only what follows the last assistant message", () => {
    const turn = readAgUiTurn(
      runInput({
        messages: [
          user("m1", "first"),
          assistant("m2", "answer"),
          user("m3", " second "),
          user("m4", "third"),
        ],
      }),
    );
    expect(turn.prompt).toBe("second\n\nthird");
    expect(turn.history.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(turn.toolResults).toEqual([]);
  });

  it("flattens multimodal user content to its text", () => {
    const turn = readAgUiTurn(
      runInput({
        messages: [
          {
            id: "m1",
            role: "user",
            content: [
              { type: "text", text: "look at this" },
              {
                type: "image",
                source: { type: "url", value: "https://example.com/a.png" },
              },
            ],
          },
        ],
      }),
    );
    expect(turn.prompt).toBe("look at this");
  });

  it("separates the caller's tool results and resume entries", () => {
    const turn = readAgUiTurn(
      runInput({
        messages: [
          user("m1", "go"),
          assistant("m2", ""),
          { id: "m3", role: "tool", toolCallId: "call-1", content: "done" },
        ],
        resume: [{ interruptId: "i1", status: "resolved" }],
      }),
    );
    expect(turn.prompt).toBe("");
    expect(turn.toolResults.map((result) => result.toolCallId)).toEqual([
      "call-1",
    ]);
    expect(turn.resume).toEqual([{ interruptId: "i1", status: "resolved" }]);
  });
});

describe("serveAgUi", () => {
  it("frames a source's events between the run's start and finish", async () => {
    const agent = agentOf(async function* () {
      yield { type: EventType.CUSTOM, name: "note", value: 1 };
    });
    const response = await serveAgUi(agent, post(runInput()));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(await readEvents(response)).toEqual([
      { type: "RUN_STARTED", threadId: "thread-1", runId: "run-1" },
      { type: "CUSTOM", name: "note", value: 1 },
      { type: "RUN_FINISHED", threadId: "thread-1", runId: "run-1" },
    ]);
  });

  it("keeps one start and stops at the source's own terminal event", async () => {
    const agent = agentOf(async function* (input) {
      yield {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      };
      yield { type: EventType.RUN_ERROR, message: "model unavailable" };
      yield { type: EventType.CUSTOM, name: "late", value: null };
    });
    const events = await readEvents(await serveAgUi(agent, post(runInput())));
    expect(types(events)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
  });

  it("reports a thrown failure as RUN_ERROR, with its code when it has one", async () => {
    const coded = silentAgent(async () => {
      throw new AgUiRunError("busy", "already running");
    });
    const plain = silentAgent(async () => {
      throw new Error("boom");
    });
    expect(
      (await readEvents(await serveAgUi(coded, post(runInput())))).at(-1),
    ).toEqual({ type: "RUN_ERROR", message: "already running", code: "busy" });
    expect(
      (await readEvents(await serveAgUi(plain, post(runInput())))).at(-1),
    ).toEqual({ type: "RUN_ERROR", message: "boom" });
  });

  it("sends nothing after a source's terminal event, whatever its cleanup does", async () => {
    vi.useFakeTimers();
    try {
      let sent = false;
      const agent: AgUiAgent = {
        run: () => ({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return {
                done: false,
                value: {
                  type: EventType.RUN_ERROR,
                  message: "model unavailable",
                },
              };
            },
            // Slow cleanup that then fails: neither a heartbeat nor a second error may follow.
            return: async () => {
              await vi.advanceTimersByTimeAsync(3000);
              throw new Error("cleanup failed");
            },
          }),
        }),
      };
      const response = await serveAgUi(agent, post(runInput()), {
        heartbeatMs: 1000,
      });
      const events = await readEvents(response);
      expect(types(events)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
      expect(events[1]).toEqual({
        type: "RUN_ERROR",
        message: "model unavailable",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a request that is not a run before any stream starts", async () => {
    const agent = silentAgent(async () => {});
    const get = new Request("http://agent.test/ag-ui");
    expect((await serveAgUi(agent, get)).status).toBe(405);
    expect((await serveAgUi(agent, post("not json"))).status).toBe(400);
    const invalid = await serveAgUi(agent, post({ threadId: "t" }));
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toEqual({
      error: "runId must be a nonempty string",
    });
  });

  it("sends heartbeats only when the host asks for them", async () => {
    vi.useFakeTimers();
    try {
      let release = (): void => {};
      const agent = silentAgent(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      const response = await serveAgUi(agent, post(runInput()), {
        heartbeatMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(2500);
      release();
      const events = await readEvents(response);
      expect(types(events)).toEqual([
        "RUN_STARTED",
        "CUSTOM",
        "CUSTOM",
        "RUN_FINISHED",
      ]);
      expect(events[1]).toEqual({
        type: "CUSTOM",
        name: "heartbeat",
        value: { runId: "run-1" },
      });

      const quiet = silentAgent(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(
        types(await readEvents(await serveAgUi(quiet, post(runInput())))),
      ).toEqual(["RUN_STARTED", "RUN_FINISHED"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["abort", true],
    ["detach", false],
  ] as const)(
    "on a closed connection, %s leaves the run aborted=%s",
    async (onDisconnect, aborted) => {
      let signal: AbortSignal | undefined;
      const agent = silentAgent(async (_input, runSignal) => {
        signal = runSignal;
        await new Promise(() => {});
      });
      const response = await serveAgUi(agent, post(runInput()), {
        onDisconnect,
      });
      await response.body?.cancel();
      expect(signal?.aborted).toBe(aborted);
    },
  );
});

describe("AgUiRunTranslator", () => {
  const translate = (events: PiSessionEventLike[]): AGUIEvent[] => {
    const translator = new AgUiRunTranslator("thread-1", "run-1");
    return [
      ...events.flatMap((e) => translator.translate(e)),
      ...translator.finish(),
    ];
  };

  it("streams reasoning then text as separate, closed messages", () => {
    const events = translate([
      {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
      },
      textDelta("Hel"),
      textDelta("lo"),
      { type: "message_end", message: { role: "assistant", content: [] } },
    ]);
    expect(types(events)).toEqual([
      "REASONING_START",
      "REASONING_MESSAGE_START",
      "REASONING_MESSAGE_CONTENT",
      "REASONING_MESSAGE_END",
      "REASONING_END",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(events[5]).toMatchObject({ messageId: "run-1:text:1" });
  });

  it("emits a message that was never streamed whole", () => {
    const events = translate([
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "all at once" }],
        },
      },
    ]);
    expect(events.slice(0, 3)).toEqual([
      {
        type: "TEXT_MESSAGE_START",
        messageId: "run-1:text:0",
        role: "assistant",
      },
      {
        type: "TEXT_MESSAGE_CONTENT",
        messageId: "run-1:text:0",
        delta: "all at once",
      },
      { type: "TEXT_MESSAGE_END", messageId: "run-1:text:0" },
    ]);
  });

  it("streams a tool call once, then its result", () => {
    const partial = (partialJson: string) => ({
      role: "assistant",
      content: [{ type: "toolCall", id: "call-1", name: "read", partialJson }],
    });
    const events = translate([
      textDelta("Reading"),
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_start",
          contentIndex: 0,
          partial: partial(""),
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_delta",
          contentIndex: 0,
          delta: '{"path":"a"}',
          partial: partial('{"path":"a"}'),
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_end",
          contentIndex: 0,
          partial: partial('{"path":"a"}'),
        },
      },
      { type: "tool_execution_start", toolCallId: "call-1", toolName: "read" },
      {
        type: "tool_execution_end",
        toolCallId: "call-1",
        result: { content: [{ type: "text", text: "file" }] },
      },
    ]);
    expect(types(events)).toEqual([
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
      "RUN_FINISHED",
    ]);
    expect(events[6]).toMatchObject({
      toolCallId: "call-1",
      content: '{"content":[{"type":"text","text":"file"}]}',
    });
  });

  it("names the message's text as the parent of its tool calls, and no other message's", () => {
    const call = (id: string): PiSessionEventLike => ({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "bash",
      args: {},
    });
    const assistantStart: PiSessionEventLike = {
      type: "message_start",
      message: { role: "assistant", content: [] },
    };
    const events = translate([
      assistantStart,
      textDelta("Looking"),
      { type: "message_end", message: { role: "assistant", content: [] } },
      call("call-1"),
      assistantStart,
      { type: "message_end", message: { role: "assistant", content: [] } },
      call("call-2"),
    ]);
    const starts = events.filter((e) => e.type === EventType.TOOL_CALL_START);
    expect(starts).toEqual([
      {
        type: "TOOL_CALL_START",
        toolCallId: "call-1",
        toolCallName: "bash",
        parentMessageId: "run-1:text:0",
      },
      { type: "TOOL_CALL_START", toolCallId: "call-2", toolCallName: "bash" },
    ]);
  });

  it("keeps each streamed call's arguments when two calls interleave", () => {
    const partial = () => ({
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-a", name: "read" },
        { type: "toolCall", id: "call-b", name: "ls" },
      ],
    });
    const update = (type: string, contentIndex: number, delta?: string) => ({
      type: "message_update",
      assistantMessageEvent: { type, contentIndex, delta, partial: partial() },
    });
    const events = translate([
      update("toolcall_start", 0),
      update("toolcall_delta", 0, '{"path":'),
      update("toolcall_start", 1),
      update("toolcall_delta", 0, '"a"}'),
      update("toolcall_delta", 1, "{}"),
      update("toolcall_end", 0),
      update("toolcall_end", 1),
    ]);
    const args = (id: string) =>
      events
        .flatMap((event) =>
          event.type === EventType.TOOL_CALL_ARGS && event.toolCallId === id
            ? [event.delta]
            : [],
        )
        .join("");
    expect(args("call-a")).toBe('{"path":"a"}');
    expect(args("call-b")).toBe("{}");
    expect(
      events.filter((event) => event.type === EventType.TOOL_CALL_END),
    ).toHaveLength(2);
  });

  it("emits a call the model did not stream in one burst", () => {
    const events = translate([
      {
        type: "tool_execution_start",
        toolCallId: "call-2",
        toolName: "bash",
        args: { command: "ls" },
      },
    ]);
    expect(events.slice(0, 3)).toEqual([
      { type: "TOOL_CALL_START", toolCallId: "call-2", toolCallName: "bash" },
      {
        type: "TOOL_CALL_ARGS",
        toolCallId: "call-2",
        delta: '{"command":"ls"}',
      },
      { type: "TOOL_CALL_END", toolCallId: "call-2" },
    ]);
  });

  it("ends in RUN_ERROR when the last model call failed, unless the caller aborted", () => {
    const failed: PiSessionEventLike = {
      type: "message_end",
      message: { role: "assistant", content: [], errorMessage: "overloaded" },
    };
    expect(translate([failed])).toEqual([
      { type: "RUN_ERROR", message: "overloaded" },
    ]);
    const translator = new AgUiRunTranslator("thread-1", "run-1");
    translator.translate(failed);
    expect(types(translator.finish(true))).toEqual(["RUN_FINISHED"]);
    expect(translator.translate(textDelta("late"))).toEqual([]);
  });
});

describe("createSessionAgUiAgent", () => {
  function fakeSession(
    turn: (emit: (event: PiSessionEventLike) => void) => Promise<void>,
    state: { messages?: unknown[]; isStreaming?: boolean } = {},
  ) {
    const listeners = new Set<(event: PiSessionEventLike) => void>();
    const session = {
      isStreaming: state.isStreaming ?? false,
      messages: state.messages ?? [],
      prompts: [] as string[],
      aborted: false,
      subscribe(listener: (event: PiSessionEventLike) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async prompt(text: string) {
        session.prompts.push(text);
        await turn((event) => listeners.forEach((listener) => listener(event)));
      },
      async abort() {
        session.aborted = true;
      },
      listenerCount: () => listeners.size,
    };
    return session satisfies AgUiPiSession;
  }

  const serve = async (session: AgUiPiSession, input = runInput()) =>
    readEvents(await serveAgUi(createSessionAgUiAgent(session), post(input)));

  it("prompts the session with the new user text and streams the turn", async () => {
    const session = fakeSession(async (emit) => {
      emit(textDelta("Hi"));
      emit({
        type: "message_end",
        message: { role: "assistant", content: [] },
      });
    });
    const events = await serve(session);
    expect(session.prompts).toEqual(["hello"]);
    expect(types(events)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(session.listenerCount()).toBe(0);
  });

  it("reports a rejected prompt as RUN_ERROR", async () => {
    const session = fakeSession(async () => {
      throw new Error("no credentials");
    });
    expect((await serve(session)).at(-1)).toEqual({
      type: "RUN_ERROR",
      message: "no credentials",
    });
  });

  it.each([
    ["busy", { isStreaming: true }, runInput()],
    [
      "unsupported_input",
      {},
      runInput({ resume: [{ interruptId: "i1", status: "resolved" }] }),
    ],
    ["empty_input", {}, runInput({ messages: [] })],
    [
      "history_unsupported",
      {},
      runInput({
        messages: [user("m1", "a"), assistant("m2", "b"), user("m3", "c")],
      }),
    ],
  ] as const)("refuses a run with code %s", async (code, state, input) => {
    const session = fakeSession(async () => {}, state);
    expect((await serve(session, input)).at(-1)).toMatchObject({
      type: "RUN_ERROR",
      code,
    });
    expect(session.prompts).toEqual([]);
  });

  it("loads the caller's history into an empty session before the turn", async () => {
    const session = fakeSession(async () => {});
    const loaded: string[][] = [];
    const agent = createSessionAgUiAgent(session, {
      loadHistory: async (messages) => {
        loaded.push(messages.map((message) => message.id));
      },
    });
    const input = runInput({
      messages: [user("m1", "a"), assistant("m2", "b"), user("m3", "c")],
    });
    await readEvents(await serveAgUi(agent, post(input)));
    expect(loaded).toEqual([["m1", "m2"]]);
    expect(session.prompts).toEqual(["c"]);
  });

  it("does not prompt a session whose client left while its history loaded", async () => {
    const session = fakeSession(async () => {});
    const controller = new AbortController();
    const agent = createSessionAgUiAgent(session, {
      // The connection closes mid-load, before the abort listener exists.
      loadHistory: async () => controller.abort(),
    });
    const input = runInput({
      messages: [user("m1", "a"), assistant("m2", "b"), user("m3", "c")],
    });
    for await (const event of agent.run(input, controller.signal)) void event;
    expect(session.prompts).toEqual([]);
  });

  it("aborts the session when the client disconnects", async () => {
    let finish = (): void => {};
    const session = fakeSession(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const response = await serveAgUi(
      createSessionAgUiAgent(session),
      post(runInput()),
    );
    await vi.waitFor(() => expect(session.prompts).toEqual(["hello"]));
    await response.body?.cancel();
    expect(session.aborted).toBe(true);
    finish();
    await vi.waitFor(() => expect(session.listenerCount()).toBe(0));
  });
});
