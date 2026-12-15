import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai/compat";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contextNote } from "../src/context/index.js";
import {
  OFFLOAD_MANIFEST,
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
import { resolveRecipe } from "../src/recipe/resolve.js";
import {
  offloadLimits,
  parseRecipeAgentSessionConfig,
} from "../src/recipe/session.js";
import {
  createAgentSession,
  type RecipeSessionHandle,
} from "../src/session.js";
import { cleanEnv, writeFixtureRecipe } from "../src/test-utils.js";

type Part = AssistantMessage["content"][number];

function message(content: Part[]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    usage: {
      input: 0,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10,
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

const sent = (messages: readonly unknown[]): string =>
  JSON.stringify(
    (messages as { role: string; content?: unknown }[]).map(
      ({ role, content }) => ({ role, content }),
    ),
  );

/** Answers request n with `reply(n, request)`, or "done", recording each request. */
function drive(
  handle: RecipeSessionHandle,
  requests: string[],
  reply: (n: number, request: string) => Part[] | undefined,
  systems: string[] = [],
): void {
  handle.session.agent.streamFunction = (_model, context) => {
    const request = sent(context.messages);
    requests.push(request);
    systems.push(
      JSON.stringify(
        (context as { systemPrompt?: unknown }).systemPrompt ??
          (context.messages as { role: string }[]).filter(
            (m) => m.role === "system",
          ),
      ),
    );
    const next = message(
      reply(requests.length - 1, request) ?? [
        { type: "text", text: "done" } as Part,
      ],
    );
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

describe("session.context.offload format", () => {
  const parse = (block: unknown) =>
    parseRecipeAgentSessionConfig("agent", { context: { offload: block } })
      ?.context?.offload;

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
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });
  const resolveWith = (tools: string) => {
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
        "    offload: true",
      ].join("\n"),
    );
    return () => resolveRecipe({ recipeDir: created.recipeDir });
  };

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
    const text =
      "1998\n1999\n2000\n\n[Showing lines 1-3 of 3000. Full output: /tmp/pi-bash-1.log]\n\nCommand exited with code 1";
    expect(piTruncation(text, undefined)).toEqual({
      kept: "1998\n1999\n2000",
      status: "\n\nCommand exited with code 1",
      fullOutputPath: "/tmp/pi-bash-1.log",
    });
    expect(
      piTruncation("x", {
        truncation: { truncated: true },
        fullOutputPath: "/tmp/a.log",
      }),
    ).toEqual({ kept: "x", status: "", fullOutputPath: "/tmp/a.log" });
    expect(piTruncation("plain output", undefined)).toBeUndefined();
  });

  it("tells the model the folder, and in auto mode to use it itself", () => {
    const on = contextNote(
      { meter: false, editing: "off", offload: { mode: "on" } },
      "",
      { folder: "outputs/.tool-outputs" },
    );
    expect(on).toContain("above about 2000 tokens is saved in full");
    expect(on).not.toContain("straight to a file");
    const auto = contextNote(
      {
        meter: false,
        editing: "off",
        offload: {
          mode: "auto",
          modelOverrides: { "a/b": { maxResultTokens: 1000 } },
        },
      },
      "",
      { folder: "/persist/.tool-outputs", model: "a/b" },
    );
    expect(auto).toContain(
      "Send any output you expect to be large straight to a file in /persist/.tool-outputs/",
    );
    expect(auto).toContain("above about 1000 tokens");
  });
});

describe("sweeping offloaded files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "recipe-offload-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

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

    expect(existsSync(join(dir, "t1.txt"))).toBe(true);
    expect(existsSync(join(dir, "t2.txt"))).toBe(false);
    expect(existsSync(join(dir, "mine.txt"))).toBe(true);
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
  const cleanups: Array<() => void> = [];
  const handles: RecipeSessionHandle[] = [];
  const saved = process.env[OUTPUTS_DIR_ENV];

  beforeEach(() => {
    delete process.env[OUTPUTS_DIR_ENV];
  });

  afterEach(async () => {
    for (const handle of handles.splice(0)) await handle.dispose();
    for (const cleanup of cleanups.splice(0)) cleanup();
    if (saved === undefined) delete process.env[OUTPUTS_DIR_ENV];
    else process.env[OUTPUTS_DIR_ENV] = saved;
  });

  function fixture(context: string[]) {
    const created = writeFixtureRecipe();
    cleanups.push(created.cleanup);
    writeFileSync(
      join(created.recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "ai:",
        "  model: anthropic/claude-haiku-5-5",
        "tools: [bash]",
        "session:",
        "  context:",
        ...context.map((line) => `    ${line}`),
      ].join("\n"),
    );
    return created;
  }

  async function open(
    created: ReturnType<typeof writeFixtureRecipe>,
    sessionManager?: SessionManager,
  ): Promise<RecipeSessionHandle> {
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
      ...(sessionManager ? { sessionManager } : {}),
    });
    handles.push(handle);
    return handle;
  }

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
      if (n === 0) return [call("t1", "bash", big)];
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
  });

  it("saves every line of a result Pi cut, and shows its start and end", async () => {
    const created = fixture(["offload: auto"]);
    const persisted = mkdtempSync(join(tmpdir(), "recipe-persisted-outputs-"));
    cleanups.push(() => rmSync(persisted, { recursive: true, force: true }));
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
      `straight to a file in ${join(persisted, ".tool-outputs")}/`,
    );
  });

  it("finds its files and their pointers again when the session resumes", async () => {
    const created = fixture(["offload: true"]);
    const sessionDir = mkdtempSync(join(tmpdir(), "recipe-offload-sessions-"));
    cleanups.push(() => rmSync(sessionDir, { recursive: true, force: true }));
    const dir = join(created.workspaceDir, "outputs", ".tool-outputs");
    const file = join(dir, "t1.txt");

    const first = await open(
      created,
      SessionManager.create(created.workspaceDir, sessionDir),
    );
    drive(first, [], (n) => (n === 0 ? [call("t1", "bash", big)] : undefined));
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
