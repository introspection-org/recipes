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
  entryFiles,
  entryIndex,
  fileEdits,
  pairedToolResults,
  transcriptEdits,
  transcriptItems,
  type WrittenItem,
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
  systems: string[] = [],
  conversation: string[] = [],
): void {
  handle.session.agent.streamFunction = (_model, context) => {
    requests.push(sent(context.messages));
    const roles = context.messages as { role: string }[];
    systems.push(JSON.stringify(roles.filter((m) => m.role === "system")));
    conversation.push(JSON.stringify(roles.filter((m) => m.role !== "system")));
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
  meter: false,
  editing: "off",
  ...fields,
});

describe("session.context format", () => {
  const parse = (block: unknown) =>
    parseRecipeAgentSessionConfig("agent", { context: block })?.context;

  it("defaults every field off", () => {
    expect(parse({})).toEqual({ meter: false, editing: "off" });
  });

  it("reads an entry-files block with its folder", () => {
    expect(parse({ editing: "files", transcript_path: "ctx" })).toEqual({
      meter: false,
      editing: "files",
      transcriptPath: "ctx",
    });
  });

  it("reads a tool block with the meter", () => {
    expect(parse({ meter: true, editing: "tool" })).toEqual({
      meter: true,
      editing: "tool",
    });
  });

  it.each([
    [{ editing: "file" }, "editing: expected off, tool, transcript or files"],
    [{ transcript_path: "t.json" }, "applies only when editing is transcript"],
    [{ prune: "auto" }, "unsupported key(s): prune"],
    [{ size: 1 }, "unsupported key(s): size"],
    [{ meter: "on" }, "meter: expected boolean"],
  ])("refuses %j", (block, error) => {
    expect(() => parse(block)).toThrow(error);
  });
});

describe("contextNote", () => {
  it("says nothing when the harness does nothing", () => {
    expect(contextNote(config({}), "t.json")).toBeUndefined();
  });

  it("names the entry folder and how to remove a call", () => {
    const note = contextNote(config({ editing: "files" }), ".context");
    expect(note).toContain(
      "Your context is in .context/, one plain-text file per entry",
    );
    expect(note).toContain("removes the calls too");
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

describe("session.context tools", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });
  const resolveWith = (tools: string, editing: string) => {
    const created = writeFixtureRecipe();
    cleanups.push(created.cleanup);
    writeFileSync(
      join(created.recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "ai:",
        "  model: anthropic/claude-haiku-5-5",
        `tools: ${tools}`,
        "session:",
        "  context:",
        `    editing: ${editing}`,
      ].join("\n"),
    );
    return () => resolveRecipe({ recipeDir: created.recipeDir });
  };

  it.each([
    ["[bash]", "transcript"],
    ["[bash]", "files"],
    ["[read, edit, write]", "files"],
    ["{include: ['*']}", "files"],
  ])("accepts tools %s for editing %s", (tools, editing) => {
    expect(resolveWith(tools, editing)).not.toThrow();
  });

  it.each([
    ["[read, edit, write]", "transcript"],
    ["[read, edit]", "files"],
    ["{include: ['*'], exclude: [bash, write]}", "files"],
  ])("refuses tools %s for editing %s", (tools, editing) => {
    expect(resolveWith(tools, editing)).toThrow("invalid agents");
  });
});

describe("entry files", () => {
  const w = (
    id: string,
    role: string,
    content: unknown,
    extra: Record<string, unknown> = {},
  ): WrittenItem => ({ item: { id, role, content, ...extra }, editable: true });
  const written = [
    w("u", "user", "go"),
    w("a1", "assistant", [
      {
        type: "toolCall",
        id: "c1",
        name: "bash",
        arguments: { command: "echo one" },
      },
    ]),
    w("r1", "toolResult", [{ type: "text", text: "one" }], {
      toolCallId: "c1",
      toolName: "bash",
    }),
    w("a2", "assistant", [
      { type: "text", text: "now two" },
      {
        type: "toolCall",
        id: "c2",
        name: "bash",
        arguments: { command: "seq 1 9" },
      },
    ]),
    w("r2", "toolResult", [{ type: "text", text: "1\n2\n3" }], {
      toolCallId: "c2",
      toolName: "bash",
    }),
  ];
  const files = entryFiles(written);
  const edited =
    (changes: Record<string, string | undefined>) => (name: string) =>
      Object.hasOwn(changes, name)
        ? changes[name]
        : files.find((f) => f.name === name)!.written;

  it("names each entry's file and marks its calls", () => {
    expect(files.map((f) => f.name)).toEqual([
      "0001-user.md",
      "0002-assistant.md",
      "0003-toolResult-bash.md",
      "0004-assistant.md",
      "0005-toolResult-bash.md",
    ]);
    expect(files[3]!.written).toBe(
      'now two\n[call c2] bash {"command":"seq 1 9"}',
    );
    expect(entryIndex(files)).toContain(
      "0004-assistant.md | assistant (calls bash) | 7 chars | now two",
    );
  });

  it("finds nothing to do in the files as written", () => {
    expect(fileEdits(files, edited({}))).toEqual([]);
  });

  it("replaces an edited file's text and keeps its call", () => {
    expect(
      fileEdits(files, edited({ "0004-assistant.md": "two\n[call c2] bash" })),
    ).toEqual([
      {
        targetId: "a2",
        replacement: {
          content: [
            { type: "text", text: "two" },
            (written[3]!.item.content as unknown[])[1],
          ],
        },
      },
    ]);
  });

  it("turns an emptied result into [omitted] and keeps its call", () => {
    expect(fileEdits(files, edited({ "0005-toolResult-bash.md": "" }))).toEqual(
      [
        {
          targetId: "r2",
          replacement: { content: [{ type: "text", text: "[omitted]" }] },
        },
      ],
    );
  });

  it("removes a call and its result when both files are emptied", () => {
    expect(
      fileEdits(
        files,
        edited({
          "0002-assistant.md": "",
          "0003-toolResult-bash.md": undefined,
        }),
      ),
    ).toEqual([
      { targetId: "a1", replacement: null },
      { targetId: "r1", replacement: null },
    ]);
  });

  it("keeps a call whose result was not emptied", () => {
    expect(fileEdits(files, edited({ "0004-assistant.md": "" }))).toEqual([
      {
        targetId: "a2",
        replacement: { content: [(written[3]!.item.content as unknown[])[1]] },
      },
    ]);
  });

  it("omits an emptied user entry", () => {
    expect(fileEdits(files, edited({ "0001-user.md": " " }))).toEqual([
      { targetId: "u", replacement: null },
    ]);
  });
});

describe("transcriptEdits", () => {
  const item = (
    id: string,
    role: string,
    content: unknown,
    editable = true,
  ): WrittenItem => ({
    item: {
      id,
      role,
      content,
      ...(role === "toolResult" ? { toolCallId: `c${id}` } : {}),
    },
    editable,
  });
  const written = [
    item("u", "user", "go"),
    item("a1", "assistant", [{ type: "toolCall", id: "ca1" }]),
    item("a1r", "toolResult", [{ type: "text", text: "long output" }]),
    item("a2", "assistant", [{ type: "toolCall", id: "ca2" }]),
    item("r2", "toolResult", [{ type: "text", text: "more" }]),
  ];
  written[2]!.item.toolCallId = "ca1";
  written[4]!.item.toolCallId = "ca2";
  const as = (items: WrittenItem[]) => items.map((w) => ({ ...w.item }));

  it("finds nothing to do in the file as written", () => {
    expect(transcriptEdits(written, as(written))).toEqual({ edits: [] });
  });

  it("writes no thinking block, and puts it back on an edited item", () => {
    const thought = {
      type: "thinking",
      thinking: "",
      thinkingSignature: "sig",
    };
    const call = { type: "toolCall", id: "c1", name: "bash", arguments: {} };
    const message = {
      role: "assistant",
      content: [thought, { type: "text", text: "plan" }, call],
    };
    const result = {
      role: "toolResult",
      toolCallId: "c1",
      content: [{ type: "text", text: "ok" }],
    };
    const user = { role: "user", content: "go" };
    const written = transcriptItems([user, message, result] as never, [
      {
        sourceEntry: { id: "u", type: "message", message: { role: "user" } },
        messages: [user],
      },
      {
        sourceEntry: {
          id: "a",
          type: "message",
          message: { role: "assistant" },
        },
        messages: [message],
      },
      {
        sourceEntry: {
          id: "r",
          type: "message",
          message: { role: "toolResult" },
        },
        messages: [result],
      },
    ]);
    expect(JSON.stringify(written.map((w) => w.item))).not.toContain("sig");
    const items = written.map((w) => ({ ...w.item }));
    items[1] = {
      ...items[1]!,
      content: [{ type: "text", text: "short" }, call],
    };
    expect(transcriptEdits(written, items)).toEqual({
      edits: [
        {
          targetId: "a",
          replacement: {
            content: [thought, { type: "text", text: "short" }, call],
          },
        },
      ],
    });
  });

  it("replaces an item whose content changed", () => {
    const items = as(written);
    items[2]!.content = [{ type: "text", text: "short" }];
    expect(transcriptEdits(written, items)).toEqual({
      edits: [
        {
          targetId: "a1r",
          replacement: { content: [{ type: "text", text: "short" }] },
        },
      ],
    });
  });

  it("omits removed items, and a new item takes the first one's place", () => {
    const items = [
      as(written)[0],
      { role: "user", content: "SUMMARY" },
      ...as(written).slice(3),
    ];
    expect(transcriptEdits(written, items)).toEqual({
      edits: [
        { targetId: "a1", replacement: { content: "SUMMARY" } },
        { targetId: "a1r", replacement: null },
      ],
    });
  });

  it("refuses a new item with nothing removed before it", () => {
    const items = [
      ...as(written).slice(0, 3),
      { role: "user", content: "note" },
      ...as(written).slice(3),
    ];
    expect(transcriptEdits(written, items)).toEqual({
      problem: "a new item must stand where items were removed",
    });
  });

  it("refuses reordered, unknown and fixed items", () => {
    const swapped = as(written);
    [swapped[1], swapped[3]] = [swapped[3]!, swapped[1]!];
    expect("problem" in transcriptEdits(written, swapped)).toBe(true);
    const unknown = as(written);
    unknown[4]!.id = "zz";
    expect(transcriptEdits(written, unknown)).toEqual({
      problem: "unknown id zz",
    });
    const fixed = [item("f", "user", "summary", false), ...written.slice(1)];
    const changed = as(fixed);
    changed[0]!.content = "other";
    expect(transcriptEdits(fixed, changed)).toEqual({
      problem: "f cannot be edited",
    });
  });

  it("refuses a call left without its result", () => {
    const items = as(written).filter((i) => i.id !== "r2");
    expect(transcriptEdits(written, items)).toEqual({
      problem: "tool calls without results: ca2",
    });
  });
});

describe("session.context in a session", () => {
  const cleanups: Array<() => void> = [];
  const handles: RecipeSessionHandle[] = [];

  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.dispose();
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function open(
    context: string[] | null,
    tools = "[bash]",
  ): Promise<{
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
        `tools: ${tools}`,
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

  it("tells the model about the meter and appends a line after each turn", async () => {
    const { handle } = await open(["meter: true"]);
    const requests: string[] = [];
    const systems: string[] = [];
    const conversation: string[] = [];
    script(handle, bigThenSmall, requests, systems, conversation);
    await handle.session.prompt("go");

    expect(systems[0]).toContain(
      "After each turn the framework appends one line",
    );
    expect(conversation[0]).not.toContain("After each turn the framework");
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
    const systems: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message([call("t2", "bash", { command: trim })], 0),
      ],
      requests,
      systems,
    );
    await handle.session.prompt("go");

    expect(systems[0]).toContain(
      "Your editable context is stored in .ctx/transcript.json",
    );
    expect(requests[1]).toContain("19999");
    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("trimmed");
    // The edit is a session entry, so Pi's own projection sends it.
    const sessionManager = handle.session.sessionManager;
    const edits = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "context_edit");
    expect(edits.length).toBeGreaterThan(0);
    const sent = sessionManager
      .buildSessionProjection()
      .messages.map((m) =>
        JSON.stringify((m as { content?: unknown }).content),
      );
    expect(sent.join()).not.toContain("19999");
  });

  it("puts a summary in place of the items the model removed", async () => {
    const { handle } = await open(["editing: transcript"]);
    const summarise =
      "python3 -c \"import json; p='.context/transcript.json'; d=json.load(open(p)); i=d['items']; " +
      "d['items']=[i[0], {'role':'user','content':'SUMMARY: counted'}]+i[3:]; json.dump(d, open(p, 'w'))\"";
    const requests: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message([call("t2", "bash", { command: summarise })], 0),
      ],
      requests,
    );
    await handle.session.prompt("go");

    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("SUMMARY: counted");
    // The summary takes the removed assistant entry's place, and the call that wrote it stays.
    expect(requests[2]).toContain(
      '"role":"assistant","content":[{"type":"text","text":"SUMMARY: counted"}]',
    );
    expect(requests[2]).toContain('"id":"t2"');
  });

  it("refuses an edit that would break the request, with a note", async () => {
    const { handle } = await open(["editing: transcript"]);
    const breakIt =
      "python3 -c \"import json; p='.context/transcript.json'; d=json.load(open(p)); " +
      "d['items']=[x for x in d['items'] if x['role']!='toolResult']; json.dump(d, open(p, 'w'))\"";
    const requests: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message([call("t2", "bash", { command: breakIt })], 0),
      ],
      requests,
    );
    await handle.session.prompt("go");

    expect(requests[2]).toContain("19999");
    expect(requests[2]).toContain(
      "was edited but not applied (tool calls without results",
    );
  });

  it("omits an emptied result file and says so in the write's result", async () => {
    const { handle } = await open(["editing: files"], "[bash, write]");
    const requests: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message(
          [
            call("t2", "write", {
              path: ".context/0003-toolResult-bash.md",
              content: "",
            }),
          ],
          0,
        ),
      ],
      requests,
    );
    await handle.session.prompt("go");

    expect(requests[1]).toContain("19999");
    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("[omitted]");
    expect(requests[2]).toContain(
      "Saved as a context edit; applies from your next turn.",
    );
    expect(
      handle.session.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "context_edit"),
    ).toHaveLength(1);
  });

  it("removes a call and its output when both files are emptied", async () => {
    const { handle } = await open(["editing: files"]);
    const requests: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "echo STEP-ONE" })], 0),
        message(
          [
            call("t2", "bash", {
              command: "seq 1 3000 | sed 's/^/STEP-TWO-/'",
            }),
          ],
          0,
        ),
        message([call("t3", "bash", { command: "echo STEP-THREE" })], 0),
        message(
          [
            call("t4", "bash", {
              command:
                ": > .context/0004-assistant.md; rm .context/0005-toolResult-bash.md",
            }),
          ],
          0,
        ),
      ],
      requests,
    );
    await handle.session.prompt("go");

    expect(requests[3]).toContain("STEP-TWO-1500");
    expect(requests[4]).not.toContain("STEP-TWO");
    expect(requests[4]).not.toContain('"id":"t2"');
    expect(requests[4]).toContain("STEP-ONE");
    expect(requests[4]).toContain("STEP-THREE");
  });

  it("sends an entry file's shortened text, and ignores new files", async () => {
    const { handle } = await open(["editing: files"]);
    const shorten =
      "printf 'first lines only' > .context/0003-toolResult-bash.md; echo note > .context/9999-mine.md";
    const requests: string[] = [];
    script(
      handle,
      [
        message([call("t1", "bash", { command: "seq 1 20000" })], 0),
        message([call("t2", "bash", { command: shorten })], 0),
      ],
      requests,
    );
    await handle.session.prompt("go");

    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("first lines only");
    expect(requests[2]).not.toContain('"text":"note');
    expect(
      handle.session.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "context_edit"),
    ).toHaveLength(1);
  });
});
