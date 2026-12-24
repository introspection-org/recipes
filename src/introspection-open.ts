/**
 * `introspection_open`: the agent asks the person to open a platform page
 * (connect an integration, a connector, their own account, a binding, add a
 * new binding, or look at a runtime, task, training or issue) and, with
 * `wait`, continues with what they did.
 *
 * It is a Recipes interaction (docs/interactions.md), so it works on every
 * host. A pause/resume host renders its own card from `details.interrupt`
 * (`metadata.kind` is `introspection_open`, `metadata.target` the target) and
 * resumes with `{ answer: "connected" | "returned" | "failed: …" }` or a
 * decline. In Pi's terminal it runs the Introspection CLI's own loopback
 * (`introspection open --wait`, `connectors authorize`), which returns when the
 * browser comes back. A `runtime`, `task`, `training` or `issue` page has nothing to finish, so on
 * every host opening it is the answer (`returned`) and nothing waits.
 */

import { spawn } from "node:child_process";

import type {
  ExtensionContext,
  ExtensionFactory,
  ExtensionUIContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import type { AskUserOutcome } from "./interaction-text.js";
import { askUser, ASK_USER_REASON_INPUT_REQUIRED } from "./interactions.js";
import {
  INTROSPECTION_OPEN_TOOL_NAME,
  introspectionOpenAction,
  introspectionOpenDone,
  introspectionOpenFailed,
  introspectionOpenIsPage,
  issueHandleProvider,
  parseIntrospectionOpenTarget,
  type IntrospectionOpenTarget,
} from "./open.js";
import type { RecipeExtensionRegistrationRegistry } from "./extensions.js";
import type { IntrospectionOpenArguments } from "./introspection-open/arguments.js";
import { INTROSPECTION_OPEN_ARGUMENTS } from "./introspection-open/arguments.generated.js";

const BUILTIN_OWNER = "<builtin:introspection_open>";

/** How long a person has to finish in the browser before the wait gives up. */
const INTROSPECTION_OPEN_TIMEOUT_MS = 60 * 60 * 1000;

/** What one CLI run ended with. */
export interface CliRunResult {
  /** The exit code, or null when the process could not start or was killed. */
  code: number | null;
  /** The last of its stderr, for a failure's reason. */
  stderr: string;
  /** Whether the executable was missing. */
  missing?: boolean;
}

/** Runs the Introspection CLI with these arguments until it exits or the signal aborts. */
type CliRunner = (
  args: readonly string[],
  signal: AbortSignal | undefined,
) => Promise<CliRunResult>;

export interface IntrospectionOpenToolOptions {
  /** The session's environment: `PI_INTERRUPT_RESUME`, `PI_ASK_USER_AUTO_APPROVE`, `INTROSPECTION_CLI`. */
  env?: NodeJS.ProcessEnv;
  /** Replaces the CLI process, for tests and hosts that embed the CLI. */
  runCli?: CliRunner;
}

const description = [
  "Ask the person to open an Introspection page: install an integration (GitHub, Slack), create a GitHub repository, add a connector, connect their own account, set up sign-in, connect a Runtime's MCP server, add a new binding (a variable, a credential, an LLM provider's key, an API endpoint, an MCP server), or look at a Runtime, task, training or Introspection issue.",
  "Name the target; never write a link yourself. With wait: true the conversation pauses until they finish, and the result is `Answer: connected`, `Answer: returned`, `Answer: failed: <reason>`, or a decline.",
  "A runtime, task, training or issue page has nothing to finish: with wait: true it answers `Answer: returned` as soon as the page opens, without waiting for the person to come back.",
  "The answer is what the person did, not proof: after `connected`, read the real state with the CLI (`introspection integrations list`, `introspection connectors connections list`, `introspection bindings mcp list`, and `introspection bindings endpoints list`, `variables list` or `credentials list` for a new binding) before saying it is connected.",
  "Call it on its own in a turn, not beside a question, so the person does one thing at a time.",
].join("\n");

/** The CLI command that runs a target's loopback, or null when the CLI has none. */
export function introspectionOpenCliArgs(
  target: IntrospectionOpenTarget,
  wait: boolean,
): string[] | null {
  const waitFlag = wait ? ["--wait"] : [];
  switch (target.kind) {
    case "connection":
      // `connectors authorize` always waits for the connection it opened.
      return wait
        ? ["connectors", "authorize", target.provider, "--subject", "user"]
        : null;
    case "integration":
      // The organization's integrations page installs every provider.
      return ["open", "--integrations", target.provider, ...waitFlag];
    case "binding":
    case "runtime":
      return ["open", "--runtime", target.runtime, ...waitFlag];
    case "task":
      return ["open", "--task", target.task, ...waitFlag];
    case "training":
      return ["open", "--training", target.training, ...waitFlag];
    case "issue":
      return ["open", "--issue", target.issue, ...waitFlag];
    case "repository":
      return [
        "open",
        "--repository",
        "--name",
        target.name,
        ...(target.template ? ["--template", target.template] : []),
        ...waitFlag,
      ];
    case "new_binding":
      return [
        "open",
        "--binding",
        target.binding,
        ...(target.provider ? ["--provider", target.provider] : []),
        ...(target.name ? ["--name", target.name] : []),
        ...(target.url ? ["--endpoint-url", target.url] : []),
        ...waitFlag,
      ];
    case "connector":
    case "sso":
      return null;
  }
}

/** Why the CLI failed, from what it printed, for the model: without links, since one can sign a person in. */
export function introspectionCliError(text: string): string {
  const lines = text
    .split("\n")
    .map((line) =>
      line
        .replace(/^error:\s*/i, "")
        .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<link>")
        .trim(),
    )
    .filter(Boolean);
  return lines.at(-1) ?? "";
}

/** The CLI on PATH (or `INTROSPECTION_CLI`), its stdout discarded and the tail of stderr kept. */
function spawnCliRunner(env: NodeJS.ProcessEnv): CliRunner {
  const command = env.INTROSPECTION_CLI?.trim() || "introspection";
  return (args, signal) =>
    new Promise((resolve) => {
      let stderr = "";
      const child = spawn(command, [...args], {
        stdio: ["ignore", "ignore", "pipe"],
        env,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4096);
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        resolve({
          code: null,
          stderr: error.message,
          ...(error.code === "ENOENT" ? { missing: true } : {}),
        });
      });
      child.once("close", (code) => resolve({ code, stderr }));
    });
}

/** Ask the person in a dialog, for a target the CLI can't wait on. */
async function askInDialog(
  target: IntrospectionOpenTarget,
  reason: string,
  ui: ExtensionUIContext,
  signal: AbortSignal | undefined,
): Promise<AskUserOutcome> {
  const done = "Done";
  const choice = await ui.select(
    `${reason}\n\n${introspectionOpenAction(target)} in the Introspection dashboard, then come back here.`,
    [done, "Not now"],
    { ...(signal ? { signal } : {}), timeout: INTROSPECTION_OPEN_TIMEOUT_MS },
  );
  return choice === done
    ? { type: "answered", answer: introspectionOpenDone(target) }
    : { type: "declined" };
}

async function runLoopback(
  target: IntrospectionOpenTarget,
  reason: string,
  ui: ExtensionUIContext,
  signal: AbortSignal | undefined,
  runCli: CliRunner,
): Promise<AskUserOutcome> {
  // A runtime, task, training or issue page has nothing to finish: like the hosted card, opening
  // it is the answer, so the CLI only opens it and the agent carries on.
  const page = introspectionOpenIsPage(target);
  const args = introspectionOpenCliArgs(target, !page);
  if (!args) return askInDialog(target, reason, ui, signal);
  ui.notify(
    page
      ? `${reason}\n${introspectionOpenAction(target)}: it opens in your browser.`
      : `${reason}\n${introspectionOpenAction(target)} in the browser that just opened; the agent continues when you're done.`,
    "info",
  );
  const result = await runCli(args, signal);
  if (signal?.aborted) throw new Error("User interaction aborted");
  if (result.missing) return askInDialog(target, reason, ui, signal);
  if (result.code === 0) {
    return { type: "answered", answer: introspectionOpenDone(target) };
  }
  return {
    type: "answered",
    answer: introspectionOpenFailed(
      introspectionCliError(result.stderr) ||
        `exit code ${result.code ?? "unknown"}`,
    ),
  };
}

function textResult(text: string, target: IntrospectionOpenTarget) {
  return {
    content: [{ type: "text" as const, text }],
    details: { target, waited: false },
  };
}

/** Without `wait`: open the page where this host can, and carry on. */
async function openWithoutWaiting(
  target: IntrospectionOpenTarget,
  ctx: ExtensionContext,
  runCli: CliRunner,
  signal: AbortSignal | undefined,
) {
  const args = ctx.hasUI ? introspectionOpenCliArgs(target, false) : null;
  if (args) {
    const result = await runCli(args, signal);
    if (result.code === 0) {
      return textResult(
        `Opened it for the person (${introspectionOpenAction(target)}). Nothing paused: don't assume they did anything; check the state before relying on it.`,
        target,
      );
    }
  }
  return textResult(
    `Nothing was opened and nothing paused. Ask the person in your reply to ${introspectionOpenAction(target).toLowerCase()} in the Introspection dashboard, or call introspection_open again with wait: true so they can do it from here.`,
    target,
  );
}

export function createIntrospectionOpenTool(
  options: IntrospectionOpenToolOptions = {},
): ToolDefinition {
  const env = () => options.env ?? process.env;
  const tool: ToolDefinition = {
    name: INTROSPECTION_OPEN_TOOL_NAME,
    label: "Open in Introspection",
    description,
    promptSnippet:
      "Ask the person to connect something or open a page, and wait for them",
    promptGuidelines: [
      "When the person must connect an integration, a connector or their own account, or look at a Runtime, task, training or Introspection issue, use introspection_open with wait: true instead of writing a link.",
      "introspection_open with wait: true answers `returned` for a Runtime, task, training or issue page as soon as it opens; the person may still be looking at it.",
    ],
    parameters: INTROSPECTION_OPEN_ARGUMENTS as unknown as TSchema,
    // Interactions must not race other tools: a host pause would strand
    // half-finished parallel calls.
    executionMode: "sequential",
    async execute(toolCallId, rawParams, signal, _onUpdate, ctx) {
      const params = rawParams as IntrospectionOpenArguments;
      const parsed = parseIntrospectionOpenTarget(params.target);
      if (!parsed && params.target.kind === "issue") {
        const issue = params.target.issue.trim();
        const provider = issueHandleProvider(issue);
        throw new Error(
          provider && provider !== "introspection"
            ? `${issue} is a ${provider} issue, which introspection_open can't show; share the issue's link from ${provider} instead.`
            : "introspection_open shows an Introspection issue by its handle as the issues tool returned it (introspection:I-7) or its id.",
        );
      }
      if (!parsed) {
        throw new Error(
          "introspection_open needs a target with its kind's fields filled in.",
        );
      }
      const reason = params.reason.trim() || introspectionOpenAction(parsed);
      const runCli = options.runCli ?? spawnCliRunner(env());
      if (params.wait !== true) {
        return openWithoutWaiting(parsed, ctx, runCli, signal);
      }
      const result = await askUser(
        {
          reason: ASK_USER_REASON_INPUT_REQUIRED,
          message: reason,
          metadata: {
            kind: INTROSPECTION_OPEN_TOOL_NAME,
            target: parsed,
            action: introspectionOpenAction(parsed),
          },
          display: {
            kind: INTROSPECTION_OPEN_TOOL_NAME,
            title: introspectionOpenAction(parsed),
            body: reason,
          },
          expiresAt: new Date(
            Date.now() + INTROSPECTION_OPEN_TIMEOUT_MS,
          ).toISOString(),
        },
        {
          toolCallId,
          ctx,
          signal,
          timeoutMs: INTROSPECTION_OPEN_TIMEOUT_MS,
          env: env(),
          interactive: (ui) => runLoopback(parsed, reason, ui, signal, runCli),
        },
      );
      return {
        content: result.content,
        details: { ...result.details, target: parsed, waited: true },
      };
    },
  };
  return tool as unknown as ToolDefinition;
}

/**
 * An extension factory registering the built-in tool, unless a Recipe or host
 * extension already registered one by this name. Callers add it only when the
 * agent lists `introspection_open` in `tools`, after the Recipe's own extensions.
 */
export function introspectionOpenExtension(
  registrations?: RecipeExtensionRegistrationRegistry,
  env?: NodeJS.ProcessEnv,
): ExtensionFactory {
  return (pi) => {
    if (registrations?.owner("tool", INTROSPECTION_OPEN_TOOL_NAME)) return;
    registrations?.claim("tool", INTROSPECTION_OPEN_TOOL_NAME, BUILTIN_OWNER);
    pi.registerTool(createIntrospectionOpenTool(env ? { env } : {}));
  };
}

/** Whether the agent opted into the built-in tool. */
export function wantsIntrospectionOpen(agentTools: readonly string[]): boolean {
  return agentTools.includes(INTROSPECTION_OPEN_TOOL_NAME);
}
