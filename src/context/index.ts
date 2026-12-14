import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  SessionBoundaryDraft,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import type {
  RecipeAgentSessionConfig,
  RecipeContextConfig,
} from "../recipe/session.js";
import type { ContextArguments } from "./arguments.js";
import { CONTEXT_ARGUMENTS } from "./arguments.generated.js";

export const CONTEXT_TOOL_NAME = "context";
export const DEFAULT_TRANSCRIPT_PATH = ".context/transcript.json";

/** Turns `auto` expects after this one; the break-even rests on it. */
const AUTO_REMAINING_TURNS = 3;
const CHARS_PER_TOKEN = 4;
const PREVIEW_CHARS = 100;

type Part = {
  type?: string;
  text?: string;
  thinking?: string;
  arguments?: unknown;
};

export interface ContextEntry {
  id: string;
  role: "assistant" | "toolResult";
  tokens: number;
  chars: number;
  turn: number;
  preview: string;
  /** The tool that produced a result, cleared once it is edited so a result is pruned once. */
  tool?: string;
  /** An assistant entry's tool calls, which an edit keeps so every result still has its call. */
  toolCalls?: Part[];
  edited?: boolean;
}

export interface ContextPrices {
  cacheRead: number;
  cacheWrite: number;
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Part[])
    .map((part) =>
      [
        part.text,
        part.thinking,
        part.arguments === undefined
          ? undefined
          : JSON.stringify(part.arguments),
      ]
        .filter((value) => value !== undefined)
        .join(" "),
    )
    .join(" ");
}

function entry(
  id: string,
  role: ContextEntry["role"],
  body: string,
  turn: number,
  extra: Partial<ContextEntry> = {},
): ContextEntry {
  return {
    id,
    role,
    tokens: Math.ceil(body.length / CHARS_PER_TOKEN),
    chars: body.length,
    turn,
    preview: body.replace(/\s+/g, " ").slice(0, PREVIEW_CHARS),
    ...extra,
  };
}

/**
 * The tool results to stub at the end of turn `turn`, by id: only results of
 * earlier turns, which the model has already acted on, and none twice.
 *
 * `auto` prunes when the tokens no longer re-sent over the next few turns pay
 * for re-writing the cache after the first pruned entry. `threshold` prunes
 * once the context passes `maxTokens`, oldest results first, until it is at
 * `targetTokens` or nothing is left to prune.
 */
export function selectPrune(
  entries: readonly ContextEntry[],
  turn: number,
  config: RecipeContextConfig,
  contextTokens: number,
  prices: ContextPrices | undefined,
): string[] {
  const candidates = entries.filter((e) => e.tool && e.turn < turn);
  if (candidates.length === 0) return [];
  if (config.prune === "threshold") {
    const max = config.maxTokens ?? Number.POSITIVE_INFINITY;
    if (contextTokens <= max) return [];
    const target = config.targetTokens ?? Math.floor(max / 2);
    const ids: string[] = [];
    let remaining = contextTokens;
    for (const candidate of candidates) {
      if (remaining <= target) break;
      ids.push(candidate.id);
      remaining -= candidate.tokens;
    }
    return ids;
  }
  if (config.prune !== "auto" || !prices) return [];
  if (prices.cacheRead <= 0 || prices.cacheWrite <= prices.cacheRead) return [];
  // Pruning re-writes, once, the cache for what it keeps after the earliest
  // pruned entry; the pruned entries themselves are no longer sent.
  for (let i = 0; i < candidates.length; i++) {
    const first = candidates[i]!;
    const batch = new Set(candidates.slice(i));
    const kept = entries
      .slice(entries.indexOf(first) + 1)
      .filter((e) => !batch.has(e))
      .reduce((sum, e) => sum + e.tokens, 0);
    const saved = [...batch].reduce((sum, e) => sum + e.tokens, 0);
    if (
      saved * prices.cacheRead * AUTO_REMAINING_TURNS >
      kept * (prices.cacheWrite - prices.cacheRead)
    ) {
      return [...batch].map((e) => e.id);
    }
  }
  return [];
}

/** What the model is told the harness does with its context, or undefined when it does nothing. */
export function contextNote(
  config: RecipeContextConfig,
  transcriptPath: string,
): string | undefined {
  const lines: string[] = [];
  if (config.editing === "transcript") {
    lines.push(
      `Your editable context is stored in ${transcriptPath}. The framework writes it after every turn. ` +
        "You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next.",
    );
  }
  if (config.editing === "tool") {
    lines.push(
      "Your context is editable with the context tool: `list` shows its size and every entry by id, size and a preview; " +
        "`omit` drops entries and `replace` swaps them for a shorter text, from your next turn on.",
    );
  }
  if (config.editing !== "off") {
    lines.push(
      "Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work.",
    );
  }
  if (config.prune !== "off") {
    lines.push(
      "The framework replaces tool results you have already used with a short note once re-sending them costs more than it is worth; run the tool again if you need one.",
    );
  }
  if (config.meter) {
    lines.push(
      "After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time.",
    );
  }
  return lines.length > 0 ? `[harness] ${lines.join(" ")}` : undefined;
}

type Message = { role: string; content?: unknown; toolCallId?: string };

/** Why `items` would not make a valid request, or null when it would. */
export function invalidTranscript(items: unknown): string | null {
  if (!Array.isArray(items) || items.length === 0)
    return "items must be a non-empty array";
  if ((items[0] as Message)?.role !== "user")
    return "the first item must be the user's message";
  const open = new Set<string>();
  for (const item of items as Message[]) {
    if (typeof item?.role !== "string") return "every item needs a role";
    if (item.role === "assistant" && Array.isArray(item.content)) {
      for (const part of item.content as { type?: string; id?: string }[]) {
        if (part?.type === "toolCall" && part.id) open.add(part.id);
      }
    }
    if (item.role === "toolResult") {
      if (!item.toolCallId || !open.delete(item.toolCallId))
        return `a tool result (${item.toolCallId}) has no tool call before it`;
    }
  }
  return open.size
    ? `tool calls without results: ${[...open].join(", ")}`
    : null;
}

export interface ContextManagement {
  /** The `context` tool, for the host to register when `editing` is `tool`. */
  tool: ToolDefinition;
  /**
   * What the model is told at the start of a run, as a hidden message, for a
   * host that sets `noteHook: false` and returns it from its own
   * `before_agent_start` handler.
   */
  note: (
    ctx: ExtensionContext,
  ) => { customType: string; content: string; display: false } | undefined;
}

const sha = (body: string) => createHash("sha256").update(body).digest("hex");

/**
 * `session.context`: keeps what each turn re-sends small. The harness prunes
 * (`prune`), the model edits (`editing`), and a status line after each turn
 * shows the cost of not doing so (`meter`). Edits are Pi `context_edit`
 * entries, so the session file keeps the original messages.
 *
 * `config` is read when each hook runs, so one registration serves a host
 * that resolves its Recipe after extensions load. The `context` tool is
 * returned, not registered: the host registers and activates it when
 * `editing` is `tool`, so a Recipe that does not ask for it keeps the name.
 * The note telling the model what the harness does goes out from this
 * module's own `before_agent_start` handler unless `noteHook` is false.
 */
export function registerContextManagement(
  pi: ExtensionAPI,
  config: (ctx: ExtensionContext) => RecipeContextConfig | undefined,
  options: { noteHook?: boolean } = {},
): ContextManagement {
  const entries: ContextEntry[] = [];
  const queued: { targetId: string; text: string | null }[] = [];
  const totals = {
    input: 0,
    cached: 0,
    output: 0,
    cost: 0,
    context: 0,
    started: Date.now(),
  };
  let transcript = { sha: "", covered: 0, originals: 0 };
  let edited: Message[] | null = null;

  // State belongs to one session: it starts over when the session changes,
  // read from each hook's context rather than a session_start handler of its own.
  let sessionId: string | undefined;
  const forSession = (ctx: ExtensionContext) => {
    const id = ctx.sessionManager?.getSessionId?.();
    if (id === sessionId) return;
    sessionId = id;
    entries.length = 0;
    queued.length = 0;
    Object.assign(totals, {
      input: 0,
      cached: 0,
      output: 0,
      cost: 0,
      context: 0,
      started: Date.now(),
    });
    transcript = { sha: "", covered: 0, originals: 0 };
    edited = null;
  };

  const status = () =>
    `context at your last turn ${totals.context.toLocaleString("en-US")} tokens | ` +
    `output so far ${totals.output.toLocaleString("en-US")} | $${totals.cost.toFixed(2)} so far | ` +
    `${((Date.now() - totals.started) / 60_000).toFixed(1)} min elapsed`;

  const tool: ToolDefinition = {
    name: CONTEXT_TOOL_NAME,
    label: "Context",
    description:
      "Your editable context. `list` shows the context's size, then every entry by id, role, size and a preview. " +
      "`omit` drops entries and `replace` swaps them for a shorter text; the change applies from your next turn.",
    parameters: CONTEXT_ARGUMENTS as unknown as TSchema,
    async execute(_toolCallId, params: ContextArguments) {
      const reply = (body: string) => ({
        content: [{ type: "text" as const, text: body }],
        details: {},
      });
      if (params.action === "list") {
        const lines = entries.map(
          (e) =>
            `${e.id} | ${e.role}${e.tool ? ` ${e.tool}` : ""} | ${e.chars} chars | turn ${e.turn}` +
            `${e.edited ? " | edited" : ""} | ${e.preview}`,
        );
        return reply(
          `${status()}\n${lines.join("\n") || "Nothing to edit yet."}`,
        );
      }
      const ids = params.ids ?? [];
      const unknown = ids.filter((id) => !entries.some((e) => e.id === id));
      if (ids.length === 0 || unknown.length > 0) {
        return reply(
          `No entries changed: ${ids.length === 0 ? "give ids" : `unknown ids ${unknown.join(", ")}`}.`,
        );
      }
      if (params.action === "replace" && !params.text) {
        return reply("No entries changed: replace needs text.");
      }
      // replace puts its text in the first entry once and omits the rest.
      ids.forEach((id, i) =>
        queued.push({
          targetId: id,
          text: params.action === "replace" && i === 0 ? params.text! : null,
        }),
      );
      return reply(
        `${ids.length} entr${ids.length === 1 ? "y" : "ies"} ${params.action === "omit" ? "omitted" : "replaced"} from your next turn.`,
      );
    },
  } as ToolDefinition;

  const note = (ctx: ExtensionContext) => {
    const current = config(ctx);
    if (current) forSession(ctx);
    const content = current
      ? contextNote(current, current.transcriptPath ?? DEFAULT_TRANSCRIPT_PATH)
      : undefined;
    return content
      ? { customType: "context-note", content, display: false as const }
      : undefined;
  };
  if (options.noteHook !== false) {
    pi.on("before_agent_start", (_event, ctx) => {
      const message = note(ctx);
      return message ? { message } : undefined;
    });
  }

  pi.on("turn_end", (event, ctx) => {
    const current = config(ctx);
    if (!current) return undefined;
    forSession(ctx);
    const message = event.message as {
      content?: unknown;
      usage?: Record<string, number> & { cost?: { total?: number } };
    };
    const calls = Array.isArray(message.content)
      ? (message.content as Part[]).filter((part) => part.type === "toolCall")
      : [];
    entries.push(
      entry(
        event.messageEntryId,
        "assistant",
        text(message.content),
        event.turnIndex,
        {
          ...(calls.length > 0 ? { toolCalls: calls } : {}),
        },
      ),
    );
    event.toolResults.forEach((result, index) => {
      entries.push(
        entry(
          event.toolResultEntryIds[index]!,
          "toolResult",
          text(result.content),
          event.turnIndex,
          {
            tool: result.toolName,
          },
        ),
      );
    });
    const usage = message.usage;
    if (usage) {
      const sent =
        (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      totals.input += sent;
      totals.cached += usage.cacheRead ?? 0;
      totals.output += usage.output ?? 0;
      totals.cost += usage.cost?.total ?? 0;
      totals.context = sent + (usage.output ?? 0);
    }

    const edits = queued.splice(0);
    const prices = ctx.model?.cost;
    for (const id of selectPrune(
      entries,
      event.turnIndex,
      current,
      totals.context,
      prices,
    )) {
      const target = entries.find((e) => e.id === id)!;
      edits.push({
        targetId: id,
        text: `[${target.tool} result pruned: ${target.chars} characters, already used. Run it again if you need it.]`,
      });
    }

    const drafts: SessionBoundaryDraft[] = [];
    for (const edit of edits) {
      const target = entries.find((e) => e.id === edit.targetId);
      if (!target) continue;
      // A tool call and its result stay paired: an omitted result becomes a
      // note, and an edited assistant message keeps its tool calls.
      let content: Part[] | null;
      if (target.role === "toolResult") {
        content = [{ type: "text", text: edit.text ?? "[omitted]" }];
      } else {
        const textPart =
          edit.text === null ? [] : [{ type: "text", text: edit.text }];
        content = [...textPart, ...(target.toolCalls ?? [])];
        if (content.length === 0) content = null;
      }
      Object.assign(
        target,
        entry(target.id, target.role, edit.text ?? "", target.turn),
        {
          edited: true,
          tool: undefined,
          ...(target.toolCalls ? { toolCalls: target.toolCalls } : {}),
        },
      );
      drafts.push({
        type: "context_edit",
        targetId: target.id,
        replacement: content === null ? null : ({ content } as never),
      });
    }
    if (current.meter) {
      drafts.push({
        type: "custom_message",
        customType: "context-meter",
        content:
          `[harness] turn ${event.turnIndex + 1} | context ${totals.context.toLocaleString("en-US")} tokens | ` +
          `total in ${totals.input.toLocaleString("en-US")} (cached ${totals.cached.toLocaleString("en-US")}) ` +
          `out ${totals.output.toLocaleString("en-US")} | $${totals.cost.toFixed(2)} | ` +
          `${((Date.now() - totals.started) / 60_000).toFixed(1)} min elapsed`,
        display: false,
      });
    }
    if (drafts.length === 0) return undefined;
    return { entries: [...event.entries, ...drafts] };
  });

  // The editable transcript: written before each request, and the model's
  // version adopted when it changed the file, as Freehand adopts an edited
  // transcript.json. An edit that would not make a valid request is refused
  // with a note and the previous transcript is sent.
  pi.on("context", (event, ctx) => {
    const current = config(ctx);
    if (current?.editing !== "transcript") return undefined;
    forSession(ctx);
    const path = resolve(
      ctx.cwd,
      current.transcriptPath ?? DEFAULT_TRANSCRIPT_PATH,
    );
    mkdirSync(dirname(path), { recursive: true });
    const messages = event.messages as Message[];
    let note: string | null = null;
    if (transcript.sha) {
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch {
        raw = "";
      }
      if (raw && sha(raw) !== transcript.sha) {
        let items: unknown;
        try {
          items = (JSON.parse(raw) as { items?: unknown }).items;
        } catch (error) {
          note = `[harness] ${current.transcriptPath ?? DEFAULT_TRANSCRIPT_PATH} was edited but could not be loaded (${(error as Error).message}); the previous transcript is used.`;
        }
        const problem = note ? null : invalidTranscript(items);
        if (problem)
          note = `[harness] ${current.transcriptPath ?? DEFAULT_TRANSCRIPT_PATH} was edited but could not be loaded (${problem}); the previous transcript is used.`;
        if (!note) {
          edited = items as Message[];
          transcript.covered = transcript.originals;
        }
      }
    }
    const send: Message[] = edited
      ? [...edited, ...messages.slice(transcript.covered)]
      : [...messages];
    const raw = JSON.stringify({ items: send }, null, 1);
    writeFileSync(path, raw);
    transcript = { ...transcript, sha: sha(raw), originals: messages.length };
    if (note)
      send.push({ role: "user", content: [{ type: "text", text: note }] });
    return edited || note
      ? { messages: send as typeof event.messages }
      : undefined;
  });

  return { tool, note };
}

/**
 * Pi's projection keeps a tool result whose call a `context_edit` took out,
 * and the provider rejects the request; this last `context` handler drops
 * such results, for every agent, until Pi's projection does.
 */
export function registerToolPairing(pi: ExtensionAPI): void {
  pi.on("context", (event) => {
    const paired = pairedToolResults(event.messages as Message[]);
    return paired ? { messages: paired as typeof event.messages } : undefined;
  });
}

/** `messages` without tool results whose call is not in the preceding assistant message, or null when there are none. */
export function pairedToolResults(messages: Message[]): Message[] | null {
  let calls = new Set<string>();
  let dropped = false;
  const kept = messages.filter((message) => {
    if (message.role === "assistant") {
      calls = new Set(
        Array.isArray(message.content)
          ? (message.content as { type?: string; id?: string }[]).flatMap(
              (part) => (part?.type === "toolCall" && part.id ? [part.id] : []),
            )
          : [],
      );
    } else if (message.role === "toolResult") {
      if (message.toolCallId && calls.has(message.toolCallId)) return true;
      dropped = true;
      return false;
    } else if (message.role === "user") {
      calls = new Set();
    }
    return true;
  });
  return dropped ? kept : null;
}

/** The tool names `session.context` adds to a session: `context` when `editing` is `tool`. */
export function contextToolNames(session?: RecipeAgentSessionConfig): string[] {
  return session?.context?.editing === "tool" ? [CONTEXT_TOOL_NAME] : [];
}

/** An embedded session's extensions for `session.context`, and the tool-pairing guard every session gets. */
export function contextExtensions(
  session?: RecipeAgentSessionConfig,
): ExtensionFactory[] {
  const config = session?.context;
  return [
    (pi) => {
      if (config) {
        const { tool } = registerContextManagement(pi, () => config);
        if (config.editing === "tool") pi.registerTool(tool);
      }
      registerToolPairing(pi);
    },
  ];
}

export interface PiContextManagement {
  /**
   * Registers the hooks, after the host's own handlers. `load` is the host's
   * launch state for a working directory, read when each hook runs.
   */
  install(
    pi: ExtensionAPI,
    load: (
      pi: ExtensionAPI,
      cwd: string,
    ) => { resolved: { sessionConfig?: RecipeAgentSessionConfig } } | null,
  ): void;
  /**
   * Registers the `context` tool the first time `session` asks for it, and
   * names `session` when it holds anything besides `context`: `pi --recipe`
   * applies `session.context` with these hooks, and nothing else in `session`
   * has a setter in Pi's extension API.
   */
  unapplied(session?: RecipeAgentSessionConfig): "session" | undefined;
  /** The result for the host's `before_agent_start` handler: the note, as a hidden message. */
  start(
    ctx: ExtensionContext,
  ):
    { message: NonNullable<ReturnType<ContextManagement["note"]>> } | undefined;
}

/** `session.context` under `pi --recipe`, whose Recipe resolves after extensions load. */
export function piContextManagement(): PiContextManagement {
  let installed: { pi: ExtensionAPI; management: ContextManagement } | null =
    null;
  let registered = false;
  return {
    install(pi, load) {
      const management = registerContextManagement(
        pi,
        (ctx) => load(pi, ctx.cwd)?.resolved.sessionConfig?.context,
        { noteHook: false },
      );
      registerToolPairing(pi);
      installed = { pi, management };
    },
    unapplied(session) {
      if (installed && contextToolNames(session).length > 0 && !registered) {
        installed.pi.registerTool(installed.management.tool);
        registered = true;
      }
      return session && Object.keys(session).some((key) => key !== "context")
        ? "session"
        : undefined;
    },
    start(ctx) {
      const message = installed?.management.note(ctx);
      return message ? { message } : undefined;
    },
  };
}
