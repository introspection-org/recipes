import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import {
  contextNote,
  invalidTranscript,
  pairedToolResults,
  selectPrune,
  type ContextEntry,
} from "../src/context/index.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import {
  parseRecipeAgentSessionConfig,
  type RecipeContextConfig,
} from "../src/recipe/session.js";
import {
  createAgentSession,
  type RecipeSessionHandle,
} from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";

type Part = AssistantMessage["content"][number];

function message(content: Part[], input: number): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    usage: {
      input,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((part) => part.type === "toolCall")
      ? "toolUse"
      : "stop",
    timestamp: Date.now(),
  };
}

const call = (id: string, name: string, args: Record<string, unknown>): Part =>
  ({ type: "toolCall", id, name, arguments: args }) as Part;

/** What the model sees of a request: each message's role and content, not Pi's `details`. */
const sent = (messages: readonly unknown[]): string =>
  JSON.stringify(
    (messages as { role: string; content?: unknown }[]).map(
      ({ role, content }) => ({
        role,
        content,
      }),
    ),
  );

/** Answers request n with replies[n], recording what each request sends. */
function script(
  handle: RecipeSessionHandle,
  replies: AssistantMessage[],
  requests: string[],
): void {
  handle.session.agent.streamFunction = (_model, context) => {
    requests.push(sent(context.messages));
    const next =
      replies[requests.length - 1] ??
      message([{ type: "text", text: "done" } as Part], 0);
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: "start", partial: { ...next, content: [] } });
      stream.push({
        type: "done",
        reason: next.stopReason === "toolUse" ? "toolUse" : "stop",
        message: next,
      });
    });
    return stream;
  };
}

const config = (fields: Partial<RecipeContextConfig>): RecipeContextConfig => ({
  prune: "off",
  meter: false,
  editing: "off",
  ...fields,
});

const result = (id: string, turn: number, tokens: number): ContextEntry => ({
  id,
  role: "toolResult",
  tokens,
  chars: tokens * 4,
  turn,
  preview: "",
  tool: "bash",
});

describe("session.context format", () => {
  const parse = (block: unknown) =>
    parseRecipeAgentSessionConfig("agent", { context: block })?.context;

  it("defaults every field off", () => {
    expect(parse({})).toEqual({ prune: "off", meter: false, editing: "off" });
  });

  it("reads a threshold block", () => {
    expect(
      parse({
        prune: "threshold",
        max_tokens: 60000,
        target_tokens: 20000,
        meter: true,
      }),
    ).toEqual({
      prune: "threshold",
      maxTokens: 60000,
      targetTokens: 20000,
      meter: true,
      editing: "off",
    });
  });

  it.each([
    [{ prune: "sometimes" }, "prune: expected off, auto or threshold"],
    [{ editing: "file" }, "editing: expected off, tool or transcript"],
    [{ prune: "threshold" }, "max_tokens: required when prune is threshold"],
    [{ prune: "auto", max_tokens: 10 }, "apply only when prune is threshold"],
    [
      { prune: "threshold", max_tokens: 10, target_tokens: 10 },
      "target_tokens: expected less than max_tokens",
    ],
    [{ transcript_path: "t.json" }, "applies only when editing is transcript"],
    [
      { editing: "transcript", prune: "auto" },
      "prune must be off when editing is transcript",
    ],
    [{ size: 1 }, "unsupported key(s): size"],
    [{ meter: "on" }, "meter: expected boolean"],
  ])("refuses %j", (block, error) => {
    expect(() => parse(block)).toThrow(error);
  });
});

describe("selectPrune", () => {
  it("prunes nothing at or below max_tokens", () => {
    const entries = [result("a", 0, 5000)];
    expect(
      selectPrune(
        entries,
        1,
        config({ prune: "threshold", maxTokens: 6000 }),
        6000,
        undefined,
      ),
    ).toEqual([]);
  });

  it("prunes the oldest used results down to the target", () => {
    const entries = [
      result("a", 0, 3000),
      result("b", 1, 3000),
      result("c", 2, 3000),
    ];
    expect(
      selectPrune(
        entries,
        3,
        config({ prune: "threshold", maxTokens: 8000, targetTokens: 5000 }),
        10000,
        undefined,
      ),
    ).toEqual(["a", "b"]);
  });

  it("never prunes the results of the turn that just ended", () => {
    const entries = [result("a", 0, 3000), result("b", 1, 30000)];
    expect(
      selectPrune(
        entries,
        1,
        config({ prune: "threshold", maxTokens: 1000 }),
        40000,
        undefined,
      ),
    ).toEqual(["a"]);
  });

  it("prunes at break-even under auto", () => {
    const prices = { cacheRead: 0.2, cacheWrite: 5 };
    const auto = config({ prune: "auto" });
    const reply = (id: string, turn: number, tokens: number): ContextEntry => ({
      id,
      role: "assistant",
      tokens,
      chars: tokens * 4,
      turn,
      preview: "",
    });
    // Re-sending 30K for three more turns costs more than rewriting the 1K after it.
    expect(
      selectPrune(
        [result("a", 0, 30000), reply("r", 1, 1000)],
        2,
        auto,
        0,
        prices,
      ),
    ).toEqual(["a"]);
    // With 10K kept after it, the rewrite costs more.
    expect(
      selectPrune(
        [result("a", 0, 30000), reply("r", 1, 10000)],
        2,
        auto,
        0,
        prices,
      ),
    ).toEqual([]);
    expect(selectPrune([result("a", 0, 30000)], 1, auto, 0, undefined)).toEqual(
      [],
    );
  });
});

describe("contextNote", () => {
  it("says nothing when the harness does nothing", () => {
    expect(contextNote(config({}), "t.json")).toBeUndefined();
  });

  it("names the transcript file and the meter", () => {
    const note = contextNote(
      config({ editing: "transcript", meter: true }),
      "/freehand/transcript.json",
    );
    expect(note).toContain(
      "Your editable context is stored in /freehand/transcript.json",
    );
    expect(note).toContain("After each turn the framework appends one line");
  });
});

describe("invalidTranscript", () => {
  it("accepts a paired call and result", () => {
    expect(
      invalidTranscript([
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "toolCall", id: "t1" }] },
        { role: "toolResult", toolCallId: "t1" },
      ]),
    ).toBeNull();
  });

  it("refuses a call without its result", () => {
    expect(
      invalidTranscript([
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "toolCall", id: "t1" }] },
      ]),
    ).toContain("tool calls without results: t1");
  });

  it("refuses a transcript that does not start with the user", () => {
    expect(invalidTranscript([{ role: "assistant", content: [] }])).toContain(
      "first item",
    );
  });
});

describe("session.context in a session", () => {
  const cleanups: Array<() => void> = [];
  const handles: RecipeSessionHandle[] = [];

  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.dispose();
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function open(context: string[] | null): Promise<{
    handle: RecipeSessionHandle;
    workspaceDir: string;
  }> {
    const created = writeFixtureRecipe();
    cleanups.push(created.cleanup);
    writeFileSync(
      join(created.recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "ai:",
        "  model: anthropic/claude-haiku-5-5",
        "tools: [bash]",
        ...(context
          ? ["session:", "  context:", ...context.map((line) => `    ${line}`)]
          : []),
      ].join("\n"),
    );
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("anthropic", async () => ({
      type: "api_key",
      key: "test-key",
    }));
    const handle = await createAgentSession({
      recipe: resolveRecipe({ recipeDir: created.recipeDir }),
      cwd: created.workspaceDir,
      credentials,
      env: cleanEnv(),
      runController: null,
    });
    handles.push(handle);
    return { handle, workspaceDir: created.workspaceDir };
  }

  const bigThenSmall = [
    message([call("t1", "bash", { command: "seq 1 20000" })], 500),
    message([call("t2", "bash", { command: "echo small" })], 40000),
  ];

  it("stubs a used result once the context passes max_tokens", async () => {
    const { handle } = await open(["prune: threshold", "max_tokens: 10000"]);
    const requests: string[] = [];
    script(handle, bigThenSmall, requests);
    await handle.session.prompt("go");

    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain("19999");
    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("[bash result pruned:");
    expect(requests[2]).toContain("small");
  });

  it("keeps every result when the context stays under max_tokens", async () => {
    const { handle } = await open(["prune: threshold", "max_tokens: 100000"]);
    const requests: string[] = [];
    script(handle, bigThenSmall, requests);
    await handle.session.prompt("go");

    expect(requests[2]).toContain("19999");
  });

  it("tells the model about the meter and appends a line after each turn", async () => {
    const { handle } = await open(["meter: true"]);
    const requests: string[] = [];
    script(handle, bigThenSmall, requests);
    await handle.session.prompt("go");

    expect(requests[0]).toContain(
      "After each turn the framework appends one line",
    );
    expect(requests[1]).toContain("[harness] turn 1 | context 510 tokens");
    expect(requests[2]).toContain("[harness] turn 2 | context 40,010 tokens");
  });

  it("offers the context tool only when editing is tool", async () => {
    const plain = await open(null);
    expect(plain.handle.session.getActiveToolNames()).not.toContain("context");
    const { handle } = await open(["editing: tool"]);
    expect(handle.session.getActiveToolNames()).toContain("context");
  });

  it("drops an entry the model omits with the context tool, keeping its call", async () => {
    const { handle } = await open(["editing: tool"]);
    const requests: string[] = [];
    let resultId = "";
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message([call("t2", "context", { action: "list" })], 0),
      ],
      requests,
    );
    // The third reply omits the bash result, named by the id `list` gave.
    const stream = handle.session.agent.streamFunction;
    handle.session.agent.streamFunction = (model, context, options) => {
      if (requests.length === 2) {
        const listed = sent(context.messages).match(
          /([0-9a-f]{8}) \| toolResult bash/,
        );
        resultId = listed?.[1] ?? "";
        requests.push(sent(context.messages));
        const next = message(
          [call("t3", "context", { action: "omit", ids: [resultId] })],
          0,
        );
        const out = createAssistantMessageEventStream();
        queueMicrotask(() => {
          out.push({ type: "start", partial: { ...next, content: [] } });
          out.push({ type: "done", reason: "toolUse", message: next });
        });
        return out;
      }
      return stream(model, context, options);
    };
    await handle.session.prompt("go");

    expect(resultId).not.toBe("");
    expect(requests[3]).not.toContain("19999");
    expect(requests[3]).toContain("[omitted]");
    expect(requests[3]).toContain("seq 1 20000");
  });

  it("puts a replace's text in once, keeping each tool call paired", async () => {
    const { handle } = await open(["editing: tool"]);
    const requests: string[] = [];
    let ids: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message([call("t2", "context", { action: "list" })], 0),
      ],
      requests,
    );
    const stream = handle.session.agent.streamFunction;
    handle.session.agent.streamFunction = (model, context, options) => {
      if (requests.length === 2) {
        const text = sent(context.messages);
        ids = [
          /([0-9a-f]{8}) \| assistant \|[^\n]*seq 1 20000/,
          /([0-9a-f]{8}) \| toolResult bash/,
        ].map((pattern) => text.match(pattern)?.[1] ?? "");
        requests.push(text);
        const next = message(
          [
            call("t3", "context", {
              action: "replace",
              ids,
              text: "SUMMARY: counted to 20000",
            }),
          ],
          0,
        );
        const out = createAssistantMessageEventStream();
        queueMicrotask(() => {
          out.push({ type: "start", partial: { ...next, content: [] } });
          out.push({ type: "done", reason: "toolUse", message: next });
        });
        return out;
      }
      return stream(model, context, options);
    };
    await handle.session.prompt("go");

    expect(ids).not.toContain("");
    expect(requests[3]).not.toContain("19999");
    // Once in the replace call's arguments, once in place of the entries.
    expect(requests[3].split("SUMMARY: counted to 20000")).toHaveLength(3);
    expect(requests[3]).toContain("seq 1 20000");
    expect(requests[3]).toContain("[omitted]");
  });

  it.each([
    ["with session.context", ["meter: true"]],
    ["without session.context", null],
  ])(
    "drops a tool result whose call a context_edit took out, %s",
    async (_name, context) => {
      const { handle } = await open(context);
      const requests: string[] = [];
      script(
        handle,
        [
          message([call("t1", "bash", { command: "echo one" })], 0),
          message([call("t2", "bash", { command: "echo two" })], 0),
        ],
        requests,
      );
      const stream = handle.session.agent.streamFunction;
      const results: string[][] = [];
      handle.session.agent.streamFunction = (model, context, options) => {
        results.push(
          context.messages.flatMap((m) =>
            m.role === "toolResult" ? [m.toolCallId] : [],
          ),
        );
        if (requests.length === 1) {
          const sessionManager = handle.session.sessionManager;
          const target = sessionManager
            .getBranch()
            .find(
              (entry) =>
                entry.type === "message" &&
                entry.message.role === "assistant" &&
                JSON.stringify(entry.message.content).includes('"t1"'),
            );
          sessionManager.appendContextEdit(target!.id, null);
        }
        return stream(model, context, options);
      };
      await handle.session.prompt("go");

      expect(results[1]).toEqual(["t1"]);
      expect(results[2]).toEqual(["t2"]);
    },
  );

  it("pairs tool results with the preceding assistant's calls", () => {
    const assistant = (ids: string[]) => ({
      role: "assistant",
      content: ids.map((id) => ({ type: "toolCall", id })),
    });
    const result = (id: string) => ({ role: "toolResult", toolCallId: id });
    const user = { role: "user", content: "next" };

    expect(
      pairedToolResults([
        assistant(["a"]),
        result("a"),
        assistant(["b"]),
        result("b"),
      ]),
    ).toBeNull();
    expect(
      pairedToolResults([
        { role: "assistant", content: [{ type: "text", text: "summary" }] },
        result("a"),
        assistant(["b"]),
        result("b"),
      ])?.map((m) => m.toolCallId ?? m.role),
    ).toEqual(["assistant", "assistant", "b"]);
    expect(
      pairedToolResults([assistant(["a"]), user, result("a")])?.map(
        (m) => m.role,
      ),
    ).toEqual(["assistant", "user"]);
  });

  it("writes the transcript and sends the model's edit", async () => {
    const { handle } = await open([
      "editing: transcript",
      "transcript_path: .ctx/transcript.json",
    ]);
    const trim =
      "python3 -c \"import json; p='.ctx/transcript.json'; d=json.load(open(p)); " +
      "[i.update(content=[{'type':'text','text':'trimmed'}]) for i in d['items'] if i['role']=='toolResult']; " +
      "json.dump(d, open(p, 'w'))\"";
    const requests: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message([call("t2", "bash", { command: trim })], 0),
      ],
      requests,
    );
    await handle.session.prompt("go");

    expect(requests[0]).toContain(
      "Your editable context is stored in .ctx/transcript.json",
    );
    expect(requests[1]).toContain("19999");
    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("trimmed");
  });
});
