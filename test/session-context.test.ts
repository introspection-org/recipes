import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  contextExtensions,
  contextNote,
  invalidTranscript,
  entryFiles,
  entryIndex,
  fileEdits,
  meterLines,
  pairedToolResults,
  registerContextManagement,
  transcriptEdits,
  transcriptItems,
  type WrittenItem,
} from "../src/context/index.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";
import {
  parseRecipeAgentSessionConfig,
  resolveContextConfig,
  type RecipeContextConfig,
} from "../src/recipe/session.js";
import type { RecipeSessionHandle } from "../src/session.js";
import {
  answer,
  bashCalls,
  call,
  contextAgent,
  message,
  recipeSessions,
  script,
  sent,
} from "./helpers/recipe-session.js";

const config = (fields: Partial<RecipeContextConfig>): RecipeContextConfig => ({
  meter: false,
  editing: "off",
  ...fields,
});

describe("session.context format", () => {
  const parse = (block: unknown) =>
    resolveContextConfig(
      parseRecipeAgentSessionConfig("agent", { context: block })?.context,
    );

  it("defaults every field off", () => {
    expect(parse({})).toEqual({ meter: false, editing: "off" });
  });

  it("reads an entry-files block", () => {
    expect(parse({ editing: "files" })).toEqual({
      meter: false,
      editing: "files",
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
    [
      { editing: "transcript", transcript_path: "t.json" },
      "unsupported key(s): transcript_path",
    ],
    [{ prune: "auto" }, "unsupported key(s): prune"],
    [{ size: 1 }, "unsupported key(s): size"],
    [{ meter: "on" }, "meter: expected boolean"],
  ])("refuses %j", (block, error) => {
    expect(() => parse(block)).toThrow(error);
  });
});

describe("the context tool in a resumed session", () => {
  it("lists the turns the session held before it was resumed", async () => {
    const pi = createMockExtensionAPI();
    const { tool } = registerContextManagement(pi, () => ({
      meter: false,
      editing: "tool",
    }));
    const projected = (id: string, message: Record<string, unknown>) => ({
      sourceEntry: { id, type: "message", message },
      messages: [message],
    });
    const ctx = {
      cwd: "/tmp",
      sessionManager: {
        getSessionId: () => "resumed",
        buildSessionProjection: () => ({
          entries: [
            projected("u1", { role: "user", content: "go" }),
            projected("a1", {
              role: "assistant",
              content: [{ type: "toolCall", id: "c1", name: "bash" }],
            }),
            projected("r1", {
              role: "toolResult",
              toolName: "bash",
              toolCallId: "c1",
              content: [{ type: "text", text: "earlier output" }],
            }),
          ],
        }),
      },
    };
    await pi.emitExtensionEvent(
      { type: "context", messages: [] } as never,
      ctx as never,
    );

    const run = tool.execute as unknown as (
      id: string,
      params: unknown,
    ) => Promise<unknown>;
    const listed = await run("t", { action: "list" });
    const shown = JSON.stringify(listed);
    expect(shown).toContain("a1");
    expect(shown).toContain("r1");
    expect(shown).toContain("earlier output");
    const omitted = await run("t", { action: "omit", ids: ["r1"] });
    expect(JSON.stringify(omitted)).not.toContain("unknown ids");
  });

  it("offers only the entries a compaction kept", async () => {
    const pi = createMockExtensionAPI();
    const { tool } = registerContextManagement(pi, () => ({
      meter: false,
      editing: "tool",
    }));
    const projected = (id: string, message: Record<string, unknown>) => ({
      sourceEntry: { id, type: "message", message },
      messages: [message],
    });
    const turn = (n: number) => [
      projected(`a${n}`, {
        role: "assistant",
        content: [{ type: "toolCall", id: `c${n}`, name: "bash" }],
      }),
      projected(`r${n}`, {
        role: "toolResult",
        toolName: "bash",
        toolCallId: `c${n}`,
        content: [{ type: "text", text: `output ${n}` }],
      }),
    ];
    let entries = [
      projected("u", { role: "user", content: "go" }),
      ...turn(1),
      ...turn(2),
    ];
    const ctx = {
      cwd: "/tmp",
      sessionManager: {
        getSessionId: () => "compacted",
        buildSessionProjection: () => ({ entries }),
      },
    };
    await pi.emitExtensionEvent(
      { type: "context", messages: [] } as never,
      ctx as never,
    );
    const run = tool.execute as unknown as (
      id: string,
      params: unknown,
    ) => Promise<unknown>;
    await run("t", { action: "omit", ids: ["r1"] });

    // The compaction summarised turn 1 away: only turn 2 is still sent.
    entries = [
      { sourceEntry: { id: "s", type: "compaction" }, messages: [] } as never,
      ...turn(2),
    ];
    await pi.emitExtensionEvent(
      { type: "session_compact" } as never,
      ctx as never,
    );
    const shown = JSON.stringify(await run("t", { action: "list" }));
    expect(shown).not.toContain("r1");
    expect(shown).toContain("r2");
    expect(
      JSON.stringify(await run("t", { action: "omit", ids: ["a1"] })),
    ).toContain("unknown ids a1");
  });
});

describe("a subagent's editable folder", () => {
  it("writes a subagent's files in its own folder, apart from its parent's", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "recipe-context-child-"));
    try {
      const user = { role: "user", content: "go" };
      const answer = {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
      };
      const sessionFor = (id: string) => ({
        getSessionId: () => id,
        getBranch: () => [
          { id: "u", type: "message", message: user },
          { id: "a", type: "message", message: answer },
        ],
        buildSessionProjection: () => ({
          entries: [
            {
              sourceEntry: { id: "u", type: "message", message: user },
              messages: [user],
            },
            {
              sourceEntry: { id: "a", type: "message", message: answer },
              messages: [answer],
            },
          ],
        }),
      });
      const write = async (role: string | undefined, id: string) => {
        const pi = createMockExtensionAPI();
        for (const factory of contextExtensions(
          { context: { editing: "files" } },
          role,
        ))
          await factory(pi as never);
        await pi.emitExtensionEvent(
          { type: "context", messages: [user, answer] } as never,
          { cwd, sessionManager: sessionFor(id) } as never,
        );
      };
      await write("root", "parent-session");
      await write("subagent", "child-session-0123456789ab");

      expect(readFileSync(join(cwd, ".context", "0001-user.md"), "utf8")).toBe(
        "go",
      );
      expect(
        readFileSync(
          join(cwd, ".context", "0123456789ab", "0001-user.md"),
          "utf8",
        ),
      ).toBe("go");
      // The child's write left the parent's files alone.
      expect(existsSync(join(cwd, ".context", "0002-assistant.md"))).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("contextNote", () => {
  it("says nothing when the harness does nothing", () => {
    expect(contextNote(config({}))).toBeUndefined();
  });

  it("names the entry folder", () => {
    const note = contextNote(config({ editing: "files" }));
    expect(note).toContain("Your context is in .context/, one file per entry");
    expect(note).toContain("a new file becomes a note");
    expect(note).not.toContain("file tools");
  });

  it("explains the meter, and when to edit only where the model can", () => {
    const files = contextNote(
      config({ editing: "files", meter: true, offload: { mode: "auto" } }),
    )!;
    expect(files).toContain("After each turn a [harness] line");
    expect(files).toContain("a tenth of the window");
    expect(contextNote(config({ editing: "files" }))).not.toContain(
      "[harness]",
    );
    const meterOnly = contextNote(
      config({ meter: true, offload: { mode: "auto" } }),
    )!;
    expect(meterOnly).toContain("After each turn a [harness] line");
    expect(meterOnly).not.toContain("edit");
    expect(
      contextNote(config({ editing: "transcript", meter: true })),
    ).toContain("in an item without an id");
  });

  it("names the transcript file", () => {
    const note = contextNote(config({ editing: "transcript" }));
    expect(note).toContain("Your context is in .context/transcript.json");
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
  const sessions = recipeSessions();
  afterEach(() => sessions.dispose());
  const resolveWith = (tools: string, editing: string) =>
    sessions.resolves(contextAgent(tools, [`editing: ${editing}`]));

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

  it("counts an entry's calls in its size, and previews a call when there is no text", () => {
    expect(entryIndex(entryFiles(written))).toContain(
      '0002-assistant.md | 37 | [calls bash] [call c1] bash {"command":"echo one"}',
    );
  });

  it("heads index.md with the latest meter line rather than a file each", () => {
    const withMeter = [
      written[0]!,
      w("m1", "custom", "[harness] turn 1", { customType: "context-meter" }),
      written[1]!,
      w("m2", "custom", "[harness] turn 2", { customType: "context-meter" }),
    ];
    expect(entryFiles(withMeter).map((file) => file.name)).toEqual([
      "0001-user.md",
      "0002-assistant.md",
    ]);
    expect(meterLines(withMeter)).toEqual([
      "[harness] turn 1",
      "[harness] turn 2",
    ]);
    const index = entryIndex(entryFiles(withMeter), meterLines(withMeter));
    expect(index.startsWith("[harness] turn 2\n\nfile | chars")).toBe(true);
    expect(index).not.toContain("turn 1");
  });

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
      "0004-assistant.md | 44 | [calls bash] now two",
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

  it("removes a call and its result when both files are deleted", () => {
    expect(
      fileEdits(
        files,
        edited({
          "0002-assistant.md": undefined,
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

    // The same in entry files: the file holds no signature, and a shortened entry keeps its thinking.
    const files = entryFiles(written);
    const file = files.find((f) => f.id === "a")!;
    expect(file.written).not.toContain("sig");
    const shortened = file.written.replace("plan", "short");
    expect(
      fileEdits(files, (name) =>
        name === file.name
          ? shortened
          : files.find((f) => f.name === name)!.written,
      ),
    ).toEqual([
      {
        targetId: "a",
        replacement: {
          content: [thought, { type: "text", text: "short" }, call],
        },
      },
    ]);
  });

  it("refuses a change to anything but content, such as a renamed tool call", () => {
    const items = as(written);
    items[3]!.content = [{ type: "toolCall", id: "renamed" }];
    items[4]!.toolCallId = "renamed";
    expect(transcriptEdits(written, items)).toEqual({
      problem: "r2 changed toolCallId: only content can be edited",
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

  it("puts a summary where a user or assistant item was removed, not on a tool result", () => {
    const items = [
      as(written)[0],
      as(written)[1],
      { role: "user", content: "SUMMARY" },
    ];
    items[1] = { ...items[1]!, content: [{ type: "text", text: "looked" }] };
    // a1r alone held no place a summary survives on: its call is gone. a2 is an assistant entry, so it hosts it.
    expect(transcriptEdits(written, items)).toEqual({
      edits: [
        {
          targetId: "a1",
          replacement: { content: [{ type: "text", text: "looked" }] },
        },
        { targetId: "a1r", replacement: null },
        { targetId: "a2", replacement: { content: "SUMMARY" } },
        { targetId: "r2", replacement: null },
      ],
    });
  });

  it("refuses a summary that only a tool result whose call is gone could hold", () => {
    const items = [
      as(written)[0],
      { ...as(written)[1]!, content: [{ type: "text", text: "looked" }] },
      { role: "user", content: "SUMMARY" },
      ...as(written).slice(3),
    ];
    expect(transcriptEdits(written, items)).toEqual({
      problem:
        "a1r would be sent as a tool result with no call before it, and dropped: keep the call, or put the text where a user or assistant item was removed",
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
  const sessions = recipeSessions();
  afterEach(() => sessions.dispose());

  async function open(
    context: string[] | null,
    tools = "[bash]",
  ): Promise<{ handle: RecipeSessionHandle }> {
    const handle = await sessions.open(
      sessions.fixture(contextAgent(tools, context)),
    );
    return { handle };
  }

  /** Runs one bash call per command after `seq 1 20000`, returning each request. */
  async function afterBigOutput(
    handle: RecipeSessionHandle,
    ...commands: string[]
  ): Promise<{ requests: string[]; systems: string[] }> {
    const requests: string[] = [];
    const systems: string[] = [];
    script(handle, bashCalls("seq 1 20000", ...commands), requests, systems);
    await handle.session.prompt("go");
    return { requests, systems };
  }

  const contextEdits = (handle: RecipeSessionHandle) =>
    handle.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "context_edit");

  /**
   * `seq 1 20000`, then `list`, then the call `edit` makes from what `list`
   * showed; returns each request.
   */
  async function editAfterList(
    handle: RecipeSessionHandle,
    edit: (listed: string) => ReturnType<typeof call>,
  ): Promise<string[]> {
    const requests: string[] = [];
    const replies = [
      ...bashCalls("seq 1 20000"),
      message([call("t2", "context", { action: "list" })]),
    ];
    answer(
      handle,
      (n, context) =>
        replies[n] ??
        (n === 2 ? message([edit(sent(context.messages))]) : undefined),
      (context) => requests.push(sent(context.messages)),
    );
    await handle.session.prompt("go");
    return requests;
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

    expect(systems[0]).toContain("After each turn a [harness] line");
    expect(requests[1]).toContain(
      "[harness] turn 1 | context 510 of 1,000,000 tokens",
    );
    expect(requests[2]).toContain(
      "[harness] turn 2 | context 40,010 of 1,000,000 tokens",
    );
  });

  it("offers the context tool only when editing is tool", async () => {
    const plain = await open(null);
    expect(plain.handle.session.getActiveToolNames()).not.toContain("context");
    const { handle } = await open(["editing: tool"]);
    expect(handle.session.getActiveToolNames()).toContain("context");
  });

  it("drops an entry the model omits with the context tool, keeping its call", async () => {
    const { handle } = await open(["editing: tool"]);
    let resultId = "";
    const requests = await editAfterList(handle, (listed) => {
      resultId = listed.match(/([0-9a-f]{8}) \| toolResult bash/)?.[1] ?? "";
      return call("t3", "context", { action: "omit", ids: [resultId] });
    });

    expect(resultId).not.toBe("");
    expect(requests[3]).not.toContain("19999");
    expect(requests[3]).toContain("[omitted]");
    expect(requests[3]).toContain("seq 1 20000");
  });

  it("puts a replace's text in once, keeping each tool call paired", async () => {
    const { handle } = await open(["editing: tool"]);
    let ids: string[] = [];
    const requests = await editAfterList(handle, (listed) => {
      ids = [
        /([0-9a-f]{8}) \| assistant \|[^\n]*seq 1 20000/,
        /([0-9a-f]{8}) \| toolResult bash/,
      ].map((pattern) => listed.match(pattern)?.[1] ?? "");
      return call("t3", "context", {
        action: "replace",
        ids,
        text: "SUMMARY: counted to 20000",
      });
    });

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
    const { handle } = await open(["editing: transcript"]);
    const trim =
      "python3 -c \"import json; p='.context/transcript.json'; d=json.load(open(p)); " +
      "[i.update(content=[{'type':'text','text':'trimmed'}]) for i in d['items'] if i['role']=='toolResult']; " +
      "json.dump(d, open(p, 'w'))\"";
    const { requests, systems } = await afterBigOutput(handle, trim);

    expect(systems[0]).toContain("Your context is in .context/transcript.json");
    expect(requests[1]).toContain("19999");
    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("trimmed");
    // The edit is a session entry, so Pi's own projection sends it.
    expect(contextEdits(handle).length).toBeGreaterThan(0);
    const sent = handle.session.sessionManager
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
    const { requests } = await afterBigOutput(handle, summarise);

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
    const { requests } = await afterBigOutput(handle, breakIt);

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
        ...bashCalls("seq 1 20000"),
        message([
          call("t2", "write", {
            path: ".context/0003-toolResult-bash.md",
            content: "",
          }),
        ]),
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
    expect(contextEdits(handle)).toHaveLength(1);
  });

  it("removes a call and its output when both files are emptied", async () => {
    const { handle } = await open(["editing: files"]);
    const requests: string[] = [];
    script(
      handle,
      bashCalls(
        "echo STEP-ONE",
        "seq 1 3000 | sed 's/^/STEP-TWO-/'",
        "echo STEP-THREE",
        ": > .context/0004-assistant.md; rm .context/0005-toolResult-bash.md",
      ),
      requests,
    );
    await handle.session.prompt("go");

    expect(requests[3]).toContain("STEP-TWO-1500");
    expect(requests[4]).not.toContain("STEP-TWO");
    expect(requests[4]).not.toContain('"id":"t2"');
    expect(requests[4]).toContain("STEP-ONE");
    expect(requests[4]).toContain("STEP-THREE");
  });

  it("leaves no stale entry file behind when an omission renumbers the folder", async () => {
    const { handle } = await open(["editing: files"]);
    const omit = [2, 3, 4, 5]
      .map(
        (n) =>
          `: > .context/000${n}-${n % 2 ? "toolResult-bash" : "assistant"}.md`,
      )
      .join("; ");
    const { requests } = await afterBigOutput(
      handle,
      "echo one",
      "echo two",
      omit,
      "ls .context",
      "ls .context",
    );

    expect(requests.join("\n")).not.toContain("[note:");
    expect(requests.at(-1)).not.toContain("19999");
  });

  it("keeps every entry file's name when an earlier entry is omitted", async () => {
    const { handle } = await open(["editing: files"]);
    const { requests } = await afterBigOutput(
      handle,
      "echo one",
      ": > .context/0002-assistant.md; : > .context/0003-toolResult-bash.md",
      "ls .context",
    );
    const listing = requests.at(-1)!;

    // `ls` output: the omitted 0002 and 0003 leave a gap, and nothing moves.
    expect(listing).toContain(
      "0001-user.md\\n0004-assistant.md\\n0005-toolResult-bash.md",
    );
  });

  it("writes the same names again when the folder is deleted", async () => {
    const { handle } = await open(["editing: files"]);
    const { requests } = await afterBigOutput(
      handle,
      "echo one",
      ": > .context/0002-assistant.md; : > .context/0003-toolResult-bash.md",
      "rm -rf .context",
      "ls .context",
    );

    expect(requests.at(-1)).toContain(
      "0001-user.md\\n0004-assistant.md\\n0005-toolResult-bash.md",
    );
    expect(requests.at(-1)).not.toContain("19999");
    expect(requests.join("\n")).not.toContain("[note:");
  });

  it("sends an entry file's shortened text, and adds a new file as a note", async () => {
    const { handle } = await open(["editing: files"]);
    const shorten =
      "printf 'first lines only' > .context/0003-toolResult-bash.md; echo 'my findings' > .context/notes.md";
    const { requests } = await afterBigOutput(handle, shorten, "ls .context");

    expect(requests[2]).not.toContain("19999");
    expect(requests[2]).toContain("first lines only");
    expect(requests[3]!.split("[note: notes.md]")).toHaveLength(2);
    expect(requests[3]).toMatch(/\d{4}-custom\.md/);
    expect(requests[3]).not.toMatch(/notes\.md\\n/);
    expect(requests[2]).toContain("[note: notes.md]\\nmy findings");
    expect(contextEdits(handle)).toHaveLength(1);
    expect(requests[2]!.split("[note: notes.md]")).toHaveLength(2);
  });
});

describe("the latest step", () => {
  const sessions = recipeSessions();
  afterEach(() => sessions.dispose());
  const kept = "The latest step was kept: it can be shortened but not removed.";

  const open = (context: string[], tools = "[bash]") =>
    sessions.open(sessions.fixture(contextAgent(tools, context)));

  /** Each request, after `replies` (then "done") answer them, over `prompts`. */
  async function run(
    handle: RecipeSessionHandle,
    replies: ((n: number) => ReturnType<typeof message> | undefined)[],
    prompts = ["go"],
  ): Promise<string[]> {
    const requests: string[] = [];
    answer(
      handle,
      (n) => replies[n]?.(n),
      (context) => requests.push(sent(context.messages)),
    );
    for (const prompt of prompts) await handle.session.prompt(prompt);
    return requests;
  }

  /** The id of the newest session entry with `role`. */
  const newest = (handle: RecipeSessionHandle, role: string) =>
    handle.session.sessionManager
      .getBranch()
      .filter(
        (entry) => entry.type === "message" && entry.message.role === role,
      )
      .at(-1)!.id;

  it.each([
    ["omit", "first answer"],
    ["replace", "short"],
  ])(
    "with the context tool, refuses to omit it and allows a replace (%s)",
    async (action, shown) => {
      const handle = await open(["editing: tool"]);
      // The answer and the earlier result, in one call.
      const edit = () =>
        message([
          call("t2", "context", {
            action,
            ids: [newest(handle, "assistant"), newest(handle, "toolResult")],
            ...(action === "replace" ? { text: "short" } : {}),
          }),
        ]);
      const requests = await run(
        handle,
        [
          () => bashCalls("echo one")[0],
          () => message([{ type: "text", text: "first answer" } as never]),
          edit,
        ],
        ["go", "next"],
      );

      expect(requests.at(-1)).toContain(shown);
      expect(requests.at(-1)).toContain("[omitted]");
      if (action === "omit") expect(requests.at(-1)).toContain(kept);
      else expect(requests.at(-1)).not.toContain("first answer");
    },
  );

  it("with the context tool, keeps an entry's thinking when it replaces it", async () => {
    const handle = await open(["editing: tool"]);
    const thought = {
      type: "thinking",
      thinking: "",
      thinkingSignature: "sig-plan",
    };
    const requests = await run(handle, [
      () =>
        message([
          thought as never,
          { type: "text", text: "a long plan" } as never,
          ...bashCalls("echo one")[0]!.content.filter(
            (part) => part.type === "toolCall",
          ),
        ]),
      () =>
        message([
          call("t2", "context", {
            action: "replace",
            ids: [newest(handle, "assistant")],
            text: "short plan",
          }),
        ]),
      () => message([{ type: "text", text: "checked" } as never]),
    ]);

    const last = requests.at(-1)!;
    expect(last).toContain("short plan");
    expect(last).not.toContain("a long plan");
    expect(last).toContain("sig-plan");
  });

  const transcriptEdit = (body: string) =>
    "python3 -c \"import json; p='.context/transcript.json'; d=json.load(open(p)); i=d['items']; " +
    `${body}; json.dump(d, open(p, 'w'))"`;

  it.each([
    [
      "omits",
      "a=[x for x in i if x['role']=='assistant'][-1]; d['items']=[x for x in i if x is not a and x.get('toolCallId')!='t2']; " +
        "[x.update(content=[{'type':'text','text':'trimmed'}]) for x in d['items'] if x.get('toolCallId')=='t1']",
    ],
    [
      "shortens",
      "a=[x for x in i if x['role']=='assistant'][-1]; a['content']=[{'type':'text','text':'short step'}]+a['content']",
    ],
  ])("in the transcript, keeps it when the model %s it", async (verb, body) => {
    const handle = await open(["editing: transcript"]);
    const requests = await run(
      handle,
      bashCalls("echo one", "seq 1 20000", transcriptEdit(body)).map(
        (reply) => () => reply,
      ),
    );

    expect(requests[3]).toContain("19999");
    if (verb === "omits") {
      expect(requests[3]).toContain("trimmed");
      expect(requests[3]).not.toContain('"text":"one');
      expect(requests[3]).toContain(kept);
    } else {
      expect(requests[3]).toContain("short step");
      expect(requests[3]).not.toContain(kept);
    }
  });

  it.each([
    [
      "omits",
      ": > .context/0004-assistant.md; : > .context/0005-toolResult-bash.md; printf trimmed > .context/0003-toolResult-bash.md",
    ],
    ["shortens", "printf 'short step\\n' > .context/0004-assistant.md"],
  ])("in the entry files, keeps it when the model %s it", async (verb, cmd) => {
    const handle = await open(["editing: files"]);
    const requests = await run(
      handle,
      bashCalls("echo one", "seq 1 20000", cmd).map((reply) => () => reply),
    );

    expect(requests[3]).toContain("19999");
    if (verb === "omits") {
      expect(requests[3]).toContain("trimmed");
      expect(requests[3]).toContain(kept);
    } else {
      expect(requests[3]).toContain("short step");
      expect(requests[3]).not.toContain(kept);
    }
  });
});
