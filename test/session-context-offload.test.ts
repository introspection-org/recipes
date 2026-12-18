import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  contextNote,
  registerContextManagement,
} from "../src/context/index.js";
import {
  OFFLOAD_MANIFEST,
  OFFLOAD_SWEEP_LOG,
  OffloadManifest,
  headAndTail,
  offloadContent,
  offloadFileName,
  offloadPointer,
  piTruncation,
  shownPath,
  sweepOffloads,
} from "../src/context/offload.js";
import { OUTPUTS_DIR_ENV } from "../src/outputs.js";
import {
  offloadLimits,
  parseRecipeAgentSessionConfig,
  resolveContextConfig,
  type RecipeContextConfig,
} from "../src/recipe/session.js";
import type { RecipeSessionHandle } from "../src/session.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";
import {
  agentYaml,
  answer,
  bashCalls,
  call,
  contextAgent,
  message,
  recipeSessions,
  sent,
  text as reply,
  type Part,
} from "./helpers/recipe-session.js";

/** Whether each of `names` is in `dir`. */
const present = (dir: string, ...names: string[]) =>
  names.map((name) => existsSync(join(dir, name)));

/** Answers request n with a call from `reply(n, request)`, or "done", recording each request. */
function drive(
  handle: RecipeSessionHandle,
  requests: string[],
  reply: (n: number, request: string) => Part[] | undefined,
  systems: string[] = [],
): void {
  answer(
    handle,
    (n) => {
      const parts = reply(n, requests[n]!);
      return parts ? message(parts) : undefined;
    },
    (context) => {
      requests.push(sent(context.messages));
      systems.push(
        JSON.stringify(
          (context.messages as { role: string }[]).filter(
            (m) => m.role === "system",
          ),
        ),
      );
    },
  );
}

describe("session.context.offload format", () => {
  const parse = (block: unknown) =>
    resolveContextConfig(
      parseRecipeAgentSessionConfig("agent", { context: { offload: block } })
        ?.context,
    )?.offload;

  it.each([
    [true, { mode: "on" }],
    ["auto", { mode: "auto" }],
    [false, undefined],
    [{ mode: "off", max_result_tokens: 1000 }, undefined],
  ])("reads %j", (block, expected) => {
    expect(parse(block)).toEqual(expected);
  });

  it("reads sizes and a model's overrides", () => {
    expect(
      parse({
        mode: "auto",
        max_result_tokens: 3000,
        keep_tokens: 100,
        model_overrides: {
          "anthropic/claude-haiku-5-5": { max_result_tokens: 1000 },
        },
      }),
    ).toEqual({
      mode: "auto",
      maxResultTokens: 3000,
      keepTokens: 100,
      modelOverrides: {
        "anthropic/claude-haiku-5-5": { maxResultTokens: 1000 },
      },
    });
  });

  it("falls back from the override to the block to the default", () => {
    const offload = parse({
      mode: "auto",
      keep_tokens: 100,
      model_overrides: { "a/b": { max_result_tokens: 1000 } },
    })!;
    expect(offloadLimits(offload, "a/b")).toEqual({
      maxResultTokens: 1000,
      keepTokens: 100,
    });
    expect(offloadLimits(offload, "a/c")).toEqual({
      maxResultTokens: 8000,
      keepTokens: 100,
    });
    expect(offloadLimits({ mode: "on" })).toEqual({
      maxResultTokens: 2000,
      keepTokens: 250,
    });
  });

  it.each([
    [{ path: "out" }, "unsupported key(s): path"],
    [{ mode: "always" }, "mode: expected off, on or auto"],
    [{ max_result_tokens: 0 }, "max_result_tokens: expected integer >= 1"],
    [
      { max_result_tokens: 200, keep_tokens: 200 },
      "keep_tokens: expected less than max_result_tokens (200)",
    ],
    [
      {
        keep_tokens: 500,
        model_overrides: { "a/b": { max_result_tokens: 400 } },
      },
      'model_overrides["a/b"].keep_tokens: expected less than max_result_tokens (400)',
    ],
    [
      { model_overrides: { b: { keep_tokens: 1 } } },
      "expected <provider>/<model_id>",
    ],
    [
      { model_overrides: { "a/b": { min_chars: 1 } } },
      "unsupported key(s): min_chars",
    ],
    [
      { model_overrides: { "a/b": {} } },
      "expected max_result_tokens or keep_tokens",
    ],
    ["sometimes", "expected true, false, auto or a mapping"],
  ])("refuses %j", (block, error) => {
    expect(() => parse(block)).toThrow(error);
  });
});

describe("session.context.offload tools", () => {
  const sessions = recipeSessions();
  afterEach(() => sessions.dispose());
  const resolveWith = (tools: string) =>
    sessions.resolves(contextAgent(tools, ["offload: true"]));

  it.each(["[bash]", "[read]", "{include: ['*'], exclude: [bash]}"])(
    "accepts tools %s",
    (tools) => {
      expect(resolveWith(tools)).not.toThrow();
    },
  );

  it.each(["[edit, write]", "{include: ['*'], exclude: [bash, read]}"])(
    "refuses tools %s",
    (tools) => {
      expect(resolveWith(tools)).toThrow("invalid agents");
    },
  );
});

describe("offloading a result", () => {
  it("names a file after the call, safe as a file name", () => {
    expect(offloadFileName("toolu_01AB")).toBe("toolu_01AB.txt");
    expect(offloadFileName("call/1:x")).toBe("call_1_x.txt");
    expect(offloadFileName("../up")).toBe("__up.txt");
  });

  it("shows a path under the working directory relative to it", () => {
    expect(shownPath("/w", "/w/outputs/.tool-outputs/a.txt")).toBe(
      "outputs/.tool-outputs/a.txt",
    );
    expect(shownPath("/w", "/persist/.tool-outputs/a.txt")).toBe(
      "/persist/.tool-outputs/a.txt",
    );
  });

  it("keeps the start and the end at line breaks, with the pointer between", () => {
    const full = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    const { head, tail } = headAndTail(full, 200);
    expect(head.startsWith("line 1\n")).toBe(true);
    expect(head.endsWith("\n")).toBe(false);
    expect(tail.endsWith("line 400")).toBe(true);
    expect(tail.startsWith("line ")).toBe(true);
    const image = { type: "image", data: "x", mimeType: "image/png" };
    const content = offloadContent(
      [{ type: "text", text: full }, image],
      full,
      200,
      "outputs/.tool-outputs/t1.txt",
    );
    expect(content[1]).toBe(image);
    const text = (content[0] as { text: string }).text;
    expect(text).toBe(
      [
        head,
        offloadPointer("outputs/.tool-outputs/t1.txt", full.length),
        tail,
      ].join("\n"),
    );
    expect(text).toContain(
      `full output (${full.length.toLocaleString("en-US")} chars) saved to outputs/.tool-outputs/t1.txt`,
    );
    expect(text).not.toContain("line 200\n");
  });

  it("says when only the part the shell kept was saved", () => {
    expect(offloadPointer("f.txt", 10, true)).toContain(
      "the last 10 chars of the output (the shell kept no more)",
    );
  });

  it("finds Pi's cut, its saved output and the status after its note", () => {
    const saved = join(tmpdir(), "pi-bash-0123abcd.log");
    const text = `1998\n1999\n2000\n\n[Showing lines 1-3 of 3000. Full output: ${saved}]\n\nCommand exited with code 1`;
    expect(
      piTruncation(text, {
        truncation: { truncated: true },
        fullOutputPath: saved,
      }),
    ).toEqual({
      kept: "1998\n1999\n2000",
      status: "\n\nCommand exited with code 1",
      fullOutputPath: saved,
    });
    expect(piTruncation("plain output", undefined)).toBeUndefined();
  });

  it("trusts only Pi's details, never a note printed by the command", () => {
    const printed =
      "log line\n\n[Showing lines 1-1 of 1. Full output: /workspace/package.json]";
    expect(piTruncation(printed, undefined)).toBeUndefined();
    expect(
      piTruncation(printed, { truncation: { truncated: false } }),
    ).toBeUndefined();
    // Cut by Pi, but the path is not one Pi writes: no file is named, so none is read or deleted.
    expect(
      piTruncation("x", {
        truncation: { truncated: true },
        fullOutputPath: "/workspace/package.json",
      }),
    ).toEqual({ kept: "x", status: "" });
  });

  it("tells the model the folder, and in auto mode to use it itself", () => {
    const on = contextNote(
      { meter: false, editing: "off", offload: { mode: "on" } },
      { folder: "outputs/.tool-outputs" },
    );
    expect(on).toContain(
      "Large tool results are saved in full to outputs/.tool-outputs/",
    );
    expect(on).not.toContain("send large output there yourself");
    const auto = contextNote(
      {
        meter: false,
        editing: "off",
        offload: {
          mode: "auto",
          modelOverrides: { "a/b": { maxResultTokens: 1000 } },
        },
      },
      { folder: "/persist/.tool-outputs", model: "a/b" },
    );
    expect(auto).toContain("saved in full to /persist/.tool-outputs/");
    expect(auto).toContain("You can send large output there yourself.");
    expect(auto).not.toMatch(/tokens|2>&1|sed -n/);
  });
});

describe("offloading any tool's result", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "recipe-offload-tool-"));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  const resultOf = async (
    toolName: string,
    content: unknown[],
    input: Record<string, unknown> = {},
  ) => {
    const pi = createMockExtensionAPI();
    const config: RecipeContextConfig = {
      meter: false,
      editing: "off",
      offload: { mode: "on" },
    };
    registerContextManagement(pi, () => config);
    const [result] = await pi.emitExtensionEvent(
      {
        type: "tool_result",
        toolName,
        toolCallId: "call-9",
        input,
        content,
        isError: false,
        details: undefined,
      } as never,
      { cwd, sessionManager: { getSessionId: () => "s1" } } as never,
    );
    return result as { content: { type: string; text?: string }[] } | undefined;
  };

  it("offloads an MCP tool's text and keeps its image", async () => {
    const body = Array.from({ length: 3000 }, (_, i) => `hit ${i}`).join("\n");
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const result = await resultOf("docs_search", [
      { type: "text", text: body },
      image,
    ]);

    const file = join(cwd, "outputs", ".tool-outputs", "call-9.txt");
    expect(readFileSync(file, "utf8")).toBe(body);
    expect(result!.content[0]!.text).toContain("hit 0\n");
    expect(result!.content[0]!.text).toContain("hit 2999");
    expect(result!.content[0]!.text).toContain(
      "saved to outputs/.tool-outputs/call-9.txt",
    );
    expect(result!.content[1]).toEqual(image);
  });

  it("creates the folder before telling the model, in auto mode, to write there", async () => {
    const pi = createMockExtensionAPI();
    registerContextManagement(pi, () => ({
      meter: false,
      editing: "off",
      offload: { mode: "auto" },
    }));
    const event = { type: "before_agent_start", systemPromptOptions: {} };
    await pi.emitExtensionEvent(
      event as never,
      {
        cwd,
        sessionManager: { getSessionId: () => "s1" },
      } as never,
    );

    expect(existsSync(join(cwd, "outputs", ".tool-outputs"))).toBe(true);
    expect(
      (event.systemPromptOptions as { appendSystemPrompt?: string })
        .appendSystemPrompt,
    ).toContain("saved in full to outputs/.tool-outputs/");
  });

  it("leaves a small result, and a read of an offloaded file, as they are", async () => {
    expect(
      await resultOf("docs_search", [{ type: "text", text: "small" }]),
    ).toBeUndefined();
    expect(
      await resultOf("read", [{ type: "text", text: "x".repeat(20_000) }], {
        path: "outputs/.tool-outputs/call-1.txt",
      }),
    ).toBeUndefined();
  });
});

describe("sweeping offloaded files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "recipe-offload-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const sweepLog = (at: string) =>
    readFileSync(join(at, OFFLOAD_SWEEP_LOG), "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            kept: string[];
            deleted: string[];
            gone: string[];
          },
      );

  it("drops an entry whose file is already gone, without failing", () => {
    const manifest = new OffloadManifest(dir, "s1");
    manifest.write("t1", "one");
    rmSync(join(dir, "t1.txt"));

    expect(manifest.sweep("")).toEqual([]);
    expect([...manifest.files.keys()]).toEqual([]);
    expect(sweepLog(dir)).toEqual([
      expect.objectContaining({ kept: [], deleted: [], gone: ["t1.txt"] }),
    ]);
  });

  it("logs each sweep's kept and deleted files", () => {
    const manifest = new OffloadManifest(dir, "s1");
    manifest.write("t1", "one");
    manifest.write("t2", "two");
    manifest.sweep(".tool-outputs/t1.txt");
    manifest.sweep(".tool-outputs/t1.txt");

    expect(sweepLog(dir)).toEqual([
      expect.objectContaining({ kept: ["t1.txt", "t2.txt"], deleted: [] }),
      expect.objectContaining({ kept: ["t1.txt"], deleted: ["t2.txt"] }),
    ]);
  });

  it("keeps a mentioned file and removes one unmentioned for the grace", () => {
    const owned = new Map([
      ["a.txt", 1],
      ["b.txt", 0],
      ["c.txt", 1],
    ]);
    const { kept, removed } = sweepOffloads(
      owned,
      "see outputs/.tool-outputs/a.txt",
    );
    expect([...kept]).toEqual([
      ["a.txt", 0],
      ["b.txt", 1],
    ]);
    expect(removed).toEqual(["c.txt"]);
  });

  it("deletes only files its manifest holds, after two sweeps", () => {
    const manifest = new OffloadManifest(dir, "s1");
    manifest.write("t1", "one");
    manifest.write("t2", "two");
    writeFileSync(join(dir, "mine.txt"), "the model's own file");

    expect(manifest.sweep(".tool-outputs/t1.txt")).toEqual([]);
    expect(manifest.sweep(".tool-outputs/t1.txt")).toEqual(["t2.txt"]);

    expect(present(dir, "t1.txt", "t2.txt", "mine.txt")).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("keeps a file a compaction summary mentions", () => {
    const manifest = new OffloadManifest(dir, "s1");
    manifest.write("t1", "one");
    const context = JSON.stringify([
      {
        role: "compactionSummary",
        summary: "The test log is in outputs/.tool-outputs/t1.txt.",
      },
    ]);
    manifest.sweep(context);
    manifest.sweep(context);
    expect(existsSync(join(dir, "t1.txt"))).toBe(true);
  });

  it("reloads its own session's files and leaves another's alone", () => {
    new OffloadManifest(dir, "s1").write("t1", "one");
    const other = new OffloadManifest(dir, "s2");
    other.write("t2", "two");

    const resumed = new OffloadManifest(dir, "s1");
    expect([...resumed.files.keys()]).toEqual(["t1.txt"]);
    resumed.sweep("");
    resumed.sweep("");

    expect(existsSync(join(dir, "t1.txt"))).toBe(false);
    expect(existsSync(join(dir, "t2.txt"))).toBe(true);
    expect(
      JSON.parse(readFileSync(join(dir, OFFLOAD_MANIFEST), "utf8")),
    ).toEqual({ files: { "t2.txt": { session: "s2", misses: 0 } } });
  });
});

describe("session.context.offload in a session", () => {
  const sessions = recipeSessions();
  const saved = process.env[OUTPUTS_DIR_ENV];

  beforeEach(() => {
    delete process.env[OUTPUTS_DIR_ENV];
  });

  afterEach(async () => {
    await sessions.dispose();
    if (saved === undefined) delete process.env[OUTPUTS_DIR_ENV];
    else process.env[OUTPUTS_DIR_ENV] = saved;
  });

  const fixture = (context: string[]) =>
    sessions.fixture(contextAgent("[bash]", context));
  const open = sessions.open;
  const tempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    sessions.cleanup(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  // 1,500 lines of 6 chars: about 2,250 tokens, over the default 2,000.
  const big = { command: "seq 10001 11500" };

  it("offloads a large result, and deletes its file once edits leave it unmentioned", async () => {
    const created = fixture(["editing: tool", "offload: true"]);
    const handle = await open(created);
    const file = join(
      created.workspaceDir,
      "outputs",
      ".tool-outputs",
      "t1.txt",
    );
    const requests: string[] = [];
    const exists: boolean[] = [];
    drive(handle, requests, (n, request) => {
      exists.push(existsSync(file));
      const id = (tool: string) =>
        request.match(new RegExp(`([0-9a-f]{8}) \\| toolResult ${tool}`))?.[1];
      if (n === 0)
        return [
          call("t1", "bash", big),
          call("t6", "bash", { command: "seq 20001 21500" }),
        ];
      if (n === 1) return [call("t2", "context", { action: "list" })];
      if (n === 2)
        return [call("t3", "context", { action: "omit", ids: [id("bash")!] })];
      if (n === 3) return [call("t4", "context", { action: "list" })];
      if (n === 4)
        return [
          call("t5", "context", { action: "omit", ids: [id("context")!] }),
        ];
      return undefined;
    });
    await handle.session.prompt("go");

    expect(requests[1]).toContain("10001\\n10002");
    expect(requests[1]).toContain("11499\\n11500");
    expect(requests[1]).not.toContain("10750");
    expect(requests[1]).toContain(
      "full output (9,000 chars) saved to outputs/.tool-outputs/t1.txt",
    );
    expect(requests[3]).not.toContain("t1.txt");
    // Swept after the first edit (one miss) and the second (deleted).
    expect(exists).toEqual([false, true, true, true, true, false]);
    // The result still in the context keeps its file.
    expect(existsSync(join(dirname(file), "t6.txt"))).toBe(true);
  });

  it("saves every line of a result Pi cut, and shows its start and end", async () => {
    const created = fixture(["offload: auto"]);
    const persisted = tempDir("recipe-persisted-outputs-");
    process.env[OUTPUTS_DIR_ENV] = persisted;
    const handle = await open(created);
    const requests: string[] = [];
    const systems: string[] = [];
    drive(
      handle,
      requests,
      (n) =>
        n === 0
          ? [call("t1", "bash", { command: "seq 100001 103000" })]
          : undefined,
      systems,
    );
    // Pi's own temp file, from the bash result before any hook sees it.
    let piFile: string | undefined;
    const after = handle.session.agent.afterToolCall;
    handle.session.agent.afterToolCall = (context, signal) => {
      piFile = (context.result.details as { fullOutputPath?: string })
        ?.fullOutputPath;
      if (piFile) expect(existsSync(piFile)).toBe(true);
      return after ? after(context, signal) : Promise.resolve(undefined);
    };
    await handle.session.prompt("go");

    expect(piFile).toBeDefined();
    expect(existsSync(piFile!)).toBe(false);
    expect(requests[1]).not.toContain(piFile!);
    const file = join(persisted, ".tool-outputs", "t1.txt");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3000);
    expect(lines[0]).toBe("100001");
    expect(lines.at(-1)).toBe("103000");
    expect(requests[1]).toContain("100001\\n100002");
    expect(requests[1]).toContain("102999\\n103000");
    expect(requests[1]).toContain(`saved to ${file}`);
    expect(requests[1]).not.toContain("Full output:");
    expect(requests[1]).not.toContain("101500");
    expect(systems[0]).toContain(
      `saved in full to ${join(persisted, ".tool-outputs")}/`,
    );
  });

  it("after each compaction, keeps what the summary mentions and deletes the rest after the grace", async () => {
    const created = sessions.fixture(
      agentYaml("[bash]", [
        "session:",
        "  compaction:",
        "    keep_recent_tokens: 1",
        "  context:",
        "    offload: true",
      ]),
    );
    const handle = await open(created);
    const dir = join(created.workspaceDir, "outputs", ".tool-outputs");
    const summary = reply("The log is in outputs/.tool-outputs/t1.txt.");
    const replies = [...bashCalls(big.command, "seq 20001 21500")];
    answer(handle, (n) =>
      n < 2 ? replies[n] : n === 3 || n === 5 ? summary : undefined,
    );
    await handle.session.prompt("go");
    writeFileSync(join(dir, "mine.txt"), "the model's own notes");

    await handle.session.compact();
    expect(present(dir, "t1.txt", "t2.txt")).toEqual([true, true]);

    await handle.session.prompt("again");
    await handle.session.compact();
    expect(present(dir, "t1.txt", "t2.txt", "mine.txt")).toEqual([
      true,
      false,
      true,
    ]);
    // Only the summary still names t1's file.
    const projected = handle.session.sessionManager.buildSessionProjection()
      .messages as { role: string }[];
    expect(
      JSON.stringify(projected.filter((m) => m.role !== "compactionSummary")),
    ).not.toContain("t1.txt");
    expect(JSON.stringify(projected)).toContain("t1.txt");
    expect(
      readFileSync(join(dir, OFFLOAD_SWEEP_LOG), "utf8").trim().split("\n"),
    ).toHaveLength(2);
  });

  it("finds its files and their pointers again when the session resumes", async () => {
    const created = fixture(["offload: true"]);
    const sessionDir = tempDir("recipe-offload-sessions-");
    const dir = join(created.workspaceDir, "outputs", ".tool-outputs");
    const file = join(dir, "t1.txt");

    const first = await open(
      created,
      SessionManager.create(created.workspaceDir, sessionDir),
    );
    answer(first, (n) => (n === 0 ? bashCalls(big.command)[0] : undefined));
    await first.session.prompt("go");
    const sessionFile = first.session.sessionManager.getSessionFile()!;
    const sessionId = first.session.sessionManager.getSessionId();
    await first.dispose();

    const resumed = await open(
      created,
      SessionManager.open(sessionFile, sessionDir),
    );
    const projection = JSON.stringify(
      resumed.session.sessionManager.buildSessionProjection().messages,
    );
    expect(projection).toContain("saved to outputs/.tool-outputs/t1.txt");
    expect(existsSync(file)).toBe(true);
    expect(
      JSON.parse(readFileSync(join(dir, OFFLOAD_MANIFEST), "utf8")),
    ).toEqual({ files: { "t1.txt": { session: sessionId, misses: 0 } } });

    // Leave the result out; the next two resumes sweep it away.
    const sessionManager = resumed.session.sessionManager;
    const result = sessionManager
      .getBranch()
      .find(
        (entry) =>
          entry.type === "message" && entry.message.role === "toolResult",
      )!;
    sessionManager.appendContextEdit(result.id, {
      content: [{ type: "text", text: "[omitted]" }],
    } as never);
    await resumed.dispose();

    await (
      await open(created, SessionManager.open(sessionFile, sessionDir))
    ).dispose();
    expect(existsSync(file)).toBe(true);
    await (
      await open(created, SessionManager.open(sessionFile, sessionDir))
    ).dispose();
    expect(existsSync(file)).toBe(false);
  });
});
