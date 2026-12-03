import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { autoResolveInteractions } from "../src/interactions.js";
import {
  createIntrospectionOpenTool,
  introspectionOpenCliArgs,
  introspectionOpenExtension,
  wantsIntrospectionOpen,
  type CliRunResult,
} from "../src/introspection-open.js";
import { introspectionOpenIsPage } from "../src/open.js";
import {
  formatInteractionResume,
  INTROSPECTION_OPEN_TOOL_NAME,
  introspectionOpenAction,
  introspectionOpenDone,
  introspectionOpenTargetOf,
  parseIntrospectionOpenTarget,
} from "../src/review.js";

function fakeCtx(
  mode: "tui" | "rpc" | "print",
  selectAnswer?: string,
): { ctx: ExtensionContext; selects: string[]; notes: string[] } {
  const selects: string[] = [];
  const notes: string[] = [];
  const ui = {
    async select(title: string) {
      selects.push(title);
      return selectAnswer;
    },
    async input() {
      return undefined;
    },
    notify(message: string) {
      notes.push(message);
    },
  };
  const ctx = {
    cwd: "/tmp",
    mode,
    hasUI: mode !== "print",
    ui,
    abort() {},
  } as unknown as ExtensionContext;
  return { ctx, selects, notes };
}

function fakeCli(result: CliRunResult) {
  const calls: string[][] = [];
  return {
    calls,
    runCli: async (args: readonly string[]) => {
      calls.push([...args]);
      return result;
    },
  };
}

async function run(
  params: Record<string, unknown>,
  ctx: ExtensionContext,
  options: Parameters<typeof createIntrospectionOpenTool>[0] = {},
) {
  const tool = createIntrospectionOpenTool(options);
  const result = (await tool.execute(
    "call-1",
    params as never,
    undefined,
    undefined,
    ctx as never,
  )) as {
    content: Array<{ type: "text"; text: string }>;
    details: Record<string, any>;
  };
  return { text: result.content[0]!.text, details: result.details };
}

const github = { kind: "integration", provider: "github" };
const binding = {
  kind: "binding",
  runtime: "support",
  name: "gmail",
  environment: "staging",
};

describe("introspection_open targets", () => {
  it("keeps only the fields each kind names", () => {
    expect(
      parseIntrospectionOpenTarget({ ...binding, url: "https://evil" }),
    ).toEqual(binding);
    expect(
      parseIntrospectionOpenTarget({
        kind: "connection",
        provider: " notion ",
      }),
    ).toEqual({ kind: "connection", provider: "notion" });
    expect(parseIntrospectionOpenTarget({ kind: "url", url: "x" })).toBeNull();
    expect(
      parseIntrospectionOpenTarget({ kind: "binding", runtime: "a" }),
    ).toBeNull();
  });

  it("reads the target only from an introspection_open interrupt", () => {
    expect(
      introspectionOpenTargetOf({
        metadata: { kind: INTROSPECTION_OPEN_TOOL_NAME, target: github },
      }),
    ).toEqual(github);
    expect(
      introspectionOpenTargetOf({
        metadata: { kind: "ask_user_question", target: github },
      }),
    ).toBeNull();
  });

  it("maps each target to the CLI loopback that waits on it", () => {
    expect(
      introspectionOpenCliArgs(
        { kind: "connection", provider: "notion" },
        true,
      ),
    ).toEqual(["connectors", "authorize", "notion", "--subject", "user"]);
    expect(introspectionOpenCliArgs(github as never, true)).toEqual([
      "open",
      "--integrations",
      "github",
      "--wait",
    ]);
    expect(introspectionOpenCliArgs(binding as never, true)).toEqual([
      "open",
      "--runtime",
      "support",
      "--wait",
    ]);
    expect(
      introspectionOpenCliArgs({ kind: "task", task: "t1" }, false),
    ).toEqual(["open", "--task", "t1"]);
    expect(
      introspectionOpenCliArgs({ kind: "training", training: "tr1" }, false),
    ).toEqual(["open", "--training", "tr1"]);
    expect(
      introspectionOpenCliArgs({ kind: "sso", provider: "google" }, true),
    ).toBeNull();
  });

  it("reads an Introspection issue by its handle or id, and shows it as a page", () => {
    const id = "0199a3f2-7c1e-7b4a-9d2e-4f1a2b3c4d5e";
    for (const issue of [
      "introspection:I-7",
      "introspection:7",
      `introspection:${id}`,
      id,
    ]) {
      expect(
        parseIntrospectionOpenTarget({ kind: "issue", issue: ` ${issue} ` }),
      ).toEqual({ kind: "issue", issue });
    }
    for (const issue of ["linear:ENG-123", "jira:PROJ-4", "I-7", "", "x"]) {
      expect(parseIntrospectionOpenTarget({ kind: "issue", issue })).toBeNull();
    }
    const target = { kind: "issue", issue: "introspection:I-7" } as const;
    expect(introspectionOpenIsPage(target)).toBe(true);
    expect(introspectionOpenDone(target)).toBe("returned");
    expect(introspectionOpenAction(target)).toBe("Open the issue");
    expect(introspectionOpenCliArgs(target, false)).toEqual([
      "open",
      "--issue",
      "introspection:I-7",
    ]);
  });

  it("reads a new GitHub repository and opens it with its template", () => {
    expect(
      parseIntrospectionOpenTarget({
        kind: "repository",
        name: " my-agent ",
        template: "introspection-recipes/template-starter",
      }),
    ).toEqual({
      kind: "repository",
      provider: "github",
      name: "my-agent",
      template: "introspection-recipes/template-starter",
    });
    expect(
      parseIntrospectionOpenTarget({
        kind: "repository",
        provider: "gitlab",
        name: "x",
      }),
    ).toBeNull();
    expect(
      introspectionOpenCliArgs(
        { kind: "repository", provider: "github", name: "my-agent" },
        true,
      ),
    ).toEqual(["open", "--repository", "--name", "my-agent", "--wait"]);
  });

  it("reads a new binding, which an LLM key needs a provider for", () => {
    expect(
      parseIntrospectionOpenTarget({
        kind: "new_binding",
        binding: "llm",
        provider: " fireworks ",
        runtime: "x",
      }),
    ).toEqual({ kind: "new_binding", binding: "llm", provider: "fireworks" });
    expect(
      parseIntrospectionOpenTarget({ kind: "new_binding", binding: "llm" }),
    ).toBeNull();
    expect(
      parseIntrospectionOpenTarget({ kind: "new_binding", binding: "custom" }),
    ).toBeNull();
    const mcp = {
      kind: "new_binding",
      binding: "mcp",
      name: "docs",
      url: "https://mcp.example.com/mcp",
    } as const;
    expect(parseIntrospectionOpenTarget(mcp)).toEqual(mcp);
    expect(introspectionOpenIsPage(mcp)).toBe(false);
    expect(introspectionOpenCliArgs(mcp, true)).toEqual([
      "open",
      "--binding",
      "mcp",
      "--name",
      "docs",
      "--endpoint-url",
      "https://mcp.example.com/mcp",
      "--wait",
    ]);
    expect(
      introspectionOpenCliArgs(
        { kind: "new_binding", binding: "llm", provider: "openai" },
        false,
      ),
    ).toEqual(["open", "--binding", "llm", "--provider", "openai"]);
    for (const [target, action] of [
      [{ binding: "variable", name: "REGION" }, "Set REGION"],
      [
        { binding: "credential", name: "STRIPE_KEY" },
        "Add the STRIPE_KEY credential",
      ],
      [{ binding: "credential" }, "Add a credential"],
      [{ binding: "llm", provider: "openai" }, "Add your OpenAI key"],
      [{ binding: "llm", provider: "fireworks" }, "Add your Fireworks key"],
      [{ binding: "api" }, "Add the API endpoint"],
      [{ binding: "mcp", name: "docs" }, "Connect the docs server"],
    ] as const) {
      expect(introspectionOpenAction({ kind: "new_binding", ...target })).toBe(
        action,
      );
    }
  });
});

describe("introspection_open on a pause/resume host", () => {
  it("pauses with the target in the interrupt metadata and no options", async () => {
    const { ctx } = fakeCtx("print");
    const { text, details } = await run(
      { target: github, reason: "So I can open pull requests", wait: true },
      ctx,
      { env: { PI_INTERRUPT_RESUME: "1" } },
    );
    expect(text).toBe("Awaiting user response.");
    const interrupt = details.interrupt;
    expect(interrupt.outcome).toEqual({ type: "awaiting_user" });
    expect(interrupt.reason).toBe("input_required");
    expect(interrupt.message).toBe("So I can open pull requests");
    expect(interrupt.options).toBeUndefined();
    expect(interrupt.metadata).toMatchObject({
      kind: INTROSPECTION_OPEN_TOOL_NAME,
      target: github,
      action: "Install GitHub",
    });
    expect(typeof interrupt.expiresAt).toBe("string");
    expect(details.target).toEqual(github);
  });

  it("pauses on an issue with the issue handle in the metadata", async () => {
    const { ctx } = fakeCtx("print");
    const issue = { kind: "issue", issue: "introspection:I-7" };
    const { details } = await run(
      { target: issue, reason: "I filed this", wait: true },
      ctx,
      { env: { PI_INTERRUPT_RESUME: "1" } },
    );
    expect(details.interrupt.metadata).toEqual({
      kind: INTROSPECTION_OPEN_TOOL_NAME,
      target: issue,
      action: "Open the issue",
    });
  });

  it("refuses an issue in another tracker, pointing at its own link", async () => {
    const { ctx } = fakeCtx("tui");
    const cli = fakeCli({ code: 0, stderr: "" });
    await expect(
      run(
        { target: { kind: "issue", issue: "linear:ENG-123" }, reason: "x" },
        ctx,
        { env: {}, runCli: cli.runCli },
      ),
    ).rejects.toThrow(
      "linear:ENG-123 is a linear issue, which introspection_open can't show; share the issue's link from linear instead.",
    );
    expect(cli.calls).toEqual([]);
  });

  it("resumes with the shared envelopes", () => {
    expect(
      formatInteractionResume({
        status: "resolved",
        payload: { answer: "connected" },
      }),
    ).toBe("Answer: connected");
    expect(
      formatInteractionResume({
        status: "resolved",
        payload: { answer: "failed: access_denied" },
      }),
    ).toBe("Answer: failed: access_denied");
    expect(formatInteractionResume({ status: "cancelled" })).toBe(
      "User declined to answer. Proceed with your best judgment.",
    );
  });

  it("declines in a child agent without pausing", async () => {
    const { ctx } = fakeCtx("print");
    const { text } = await autoResolveInteractions(() =>
      run({ target: github, reason: "x", wait: true }, ctx, {
        env: { PI_INTERRUPT_RESUME: "1" },
      }),
    );
    expect(text).toBe(
      "User declined to answer. Proceed with your best judgment.",
    );
  });

  it("tells the model to ask in its reply when there is no channel", async () => {
    const { ctx } = fakeCtx("print");
    const { text } = await run(
      { target: github, reason: "x", wait: true },
      ctx,
      {
        env: {},
      },
    );
    expect(text).toContain("Ask the user in your normal assistant reply");
  });
});

describe("introspection_open in Pi's terminal", () => {
  it("answers connected when the CLI loopback succeeds", async () => {
    const { ctx, notes } = fakeCtx("tui");
    const cli = fakeCli({ code: 0, stderr: "" });
    const { text } = await run(
      {
        target: { kind: "connection", provider: "notion" },
        reason: "x",
        wait: true,
      },
      ctx,
      { env: {}, runCli: cli.runCli },
    );
    expect(cli.calls).toEqual([
      ["connectors", "authorize", "notion", "--subject", "user"],
    ]);
    expect(text).toBe("Answer: connected");
    expect(notes).toHaveLength(1);
  });

  it("opens a runtime or task page without --wait and answers returned at once", async () => {
    for (const [target, args] of [
      [
        { kind: "runtime", runtime: "support" },
        ["open", "--runtime", "support"],
      ],
      [{ kind: "task", task: "t1" }, ["open", "--task", "t1"]],
      [{ kind: "training", training: "tr1" }, ["open", "--training", "tr1"]],
      [
        { kind: "issue", issue: "introspection:I-7" },
        ["open", "--issue", "introspection:I-7"],
      ],
    ] as const) {
      const { ctx, notes } = fakeCtx("tui");
      const cli = fakeCli({ code: 0, stderr: "" });
      const { text, details } = await run(
        { target, reason: "x", wait: true },
        ctx,
        { env: {}, runCli: cli.runCli },
      );
      expect(cli.calls).toEqual([args]);
      expect(text).toBe("Answer: returned");
      expect(details.waited).toBe(true);
      expect(notes[0]).not.toContain("continues when you're done");
    }
  });

  it("keeps waiting on a binding, which the person has to finish", async () => {
    const { ctx, notes } = fakeCtx("tui");
    const cli = fakeCli({ code: 0, stderr: "" });
    const { text } = await run(
      { target: binding, reason: "x", wait: true },
      ctx,
      {
        env: {},
        runCli: cli.runCli,
      },
    );
    expect(cli.calls).toEqual([["open", "--runtime", "support", "--wait"]]);
    expect(text).toBe("Answer: connected");
    expect(notes[0]).toContain("continues when you're done");
  });

  it("waits on a new binding and answers connected once it is saved", async () => {
    const { ctx } = fakeCtx("tui");
    const cli = fakeCli({ code: 0, stderr: "" });
    const { text } = await run(
      {
        target: { kind: "new_binding", binding: "llm", provider: "fireworks" },
        reason: "x",
        wait: true,
      },
      ctx,
      { env: {}, runCli: cli.runCli },
    );
    expect(cli.calls).toEqual([
      ["open", "--binding", "llm", "--provider", "fireworks", "--wait"],
    ]);
    expect(text).toBe("Answer: connected");
  });

  it("answers failed when the CLI can't open a page", async () => {
    const { ctx } = fakeCtx("tui");
    const cli = fakeCli({ code: 1, stderr: "Error: runtime not found\n" });
    const { text } = await run(
      { target: { kind: "task", task: "t1" }, reason: "x", wait: true },
      ctx,
      { env: {}, runCli: cli.runCli },
    );
    expect(cli.calls).toEqual([["open", "--task", "t1"]]);
    expect(text).toBe("Answer: failed: runtime not found");
  });

  it("falls back to the dialog for a page when the CLI is missing", async () => {
    const { ctx, selects } = fakeCtx("tui", "Done");
    const cli = fakeCli({ code: null, stderr: "ENOENT", missing: true });
    const { text } = await run(
      {
        target: { kind: "runtime", runtime: "support" },
        reason: "x",
        wait: true,
      },
      ctx,
      { env: {}, runCli: cli.runCli },
    );
    expect(selects[0]).toContain("Open the runtime");
    expect(text).toBe("Answer: returned");
  });

  it("answers failed with the CLI's last error line", async () => {
    const { ctx } = fakeCtx("rpc");
    const cli = fakeCli({
      code: 1,
      stderr: "waiting...\nError: the provider said access_denied\n",
    });
    const { text } = await run(
      { target: github, reason: "x", wait: true },
      ctx,
      {
        env: {},
        runCli: cli.runCli,
      },
    );
    expect(text).toBe("Answer: failed: the provider said access_denied");
  });

  it("asks in a dialog for a target the CLI can't wait on", async () => {
    const { ctx, selects } = fakeCtx("tui", "Done");
    const cli = fakeCli({ code: 0, stderr: "" });
    const { text } = await run(
      {
        target: { kind: "sso", provider: "google" },
        reason: "Sign in with Google",
        wait: true,
      },
      ctx,
      { env: {}, runCli: cli.runCli },
    );
    expect(cli.calls).toEqual([]);
    expect(selects[0]).toContain("Set up Google sign-in");
    expect(text).toBe("Answer: connected");
  });

  it("falls back to the dialog when the CLI is missing, and declines on Not now", async () => {
    const { ctx } = fakeCtx("tui", "Not now");
    const cli = fakeCli({ code: null, stderr: "ENOENT", missing: true });
    const { text } = await run(
      { target: github, reason: "x", wait: true },
      ctx,
      {
        env: {},
        runCli: cli.runCli,
      },
    );
    expect(text).toBe(
      "User declined to answer. Proceed with your best judgment.",
    );
  });
});

describe("introspection_open without wait", () => {
  it("opens a page through the CLI and never pauses", async () => {
    const { ctx } = fakeCtx("tui");
    const cli = fakeCli({ code: 0, stderr: "" });
    const { text, details } = await run(
      { target: { kind: "task", task: "t1" }, reason: "x" },
      ctx,
      { env: { PI_INTERRUPT_RESUME: "1" }, runCli: cli.runCli },
    );
    expect(cli.calls).toEqual([["open", "--task", "t1"]]);
    expect(text).toContain("don't assume they did anything");
    expect(details.interrupt).toBeUndefined();
  });

  it("returns guidance where nothing can be opened", async () => {
    const { ctx } = fakeCtx("print");
    const { text, details } = await run({ target: github, reason: "x" }, ctx, {
      env: { PI_INTERRUPT_RESUME: "1" },
    });
    expect(text).toContain("Nothing was opened and nothing paused");
    expect(details.interrupt).toBeUndefined();
  });
});

describe("introspection_open registration", () => {
  it("registers only when listed and not already owned", async () => {
    expect(wantsIntrospectionOpen(["read", INTROSPECTION_OPEN_TOOL_NAME])).toBe(
      true,
    );
    expect(wantsIntrospectionOpen(["read"])).toBe(false);
    const registered: string[] = [];
    const pi = {
      registerTool: (tool: { name: string }) => registered.push(tool.name),
    };
    await introspectionOpenExtension(undefined, {})(pi as never);
    expect(registered).toEqual([INTROSPECTION_OPEN_TOOL_NAME]);
  });
});
