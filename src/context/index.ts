import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import {
  estimateTokens as estimatePiTokens,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type SessionBoundaryDraft,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import {
  offloadLimits,
  type RecipeAgentSessionConfig,
  type RecipeContextConfig,
  resolveContextConfig,
} from "../recipe/session.js";
import type { ContextArguments } from "./arguments.js";
import { CONTEXT_ARGUMENTS } from "./arguments.generated.js";
import {
  OFFLOAD_FOLDER,
  OffloadManifest,
  offloadContent,
  offloadDir,
  piTruncation,
  resultText,
  shownPath,
} from "./offload.js";

const CONTEXT_TOOL_NAME = "context";
/** The editable copy of the context, rebuilt every turn and kept out of the outputs folder. */
const CONTEXT_FOLDER = ".context";
const TRANSCRIPT_FILE = "transcript.json";

/**
 * A subagent's own folder under `.context/`, named for its session: a child
 * runs in its parent's working directory, and sharing the parent's files would
 * let one session's writes read as the other's edits.
 */
function subagentContextFolder(ctx: ExtensionContext): string {
  const id = ctx.sessionManager?.getSessionId?.() ?? "subagent";
  return `${CONTEXT_FOLDER}/${id.replace(/[^\w-]/g, "").slice(-12)}`;
}

const CHARS_PER_TOKEN = 4;
const PREVIEW_CHARS = 100;

type Part = {
  type?: string;
  text?: string;
  thinking?: string;
  arguments?: unknown;
};

interface ContextEntry {
  id: string;
  role: "assistant" | "toolResult";
  tokens: number;
  chars: number;
  turn: number;
  preview: string;
  /** The tool that produced a result, shown by `list`. */
  tool?: string;
  /** An assistant entry's tool calls, which an edit keeps so every result still has its call. */
  toolCalls?: Part[];
  /** An assistant entry's thinking blocks, put back on a replacement that keeps the entry. */
  thinking?: Part[];
  edited?: boolean;
}

/** The tool calls and thinking blocks an assistant entry keeps through an edit. */
function assistantParts(content: unknown): Partial<ContextEntry> {
  const parts = Array.isArray(content) ? (content as Part[]) : [];
  const calls = parts.filter((part) => part.type === "toolCall");
  const thinking = parts.filter((part) => part.type === "thinking");
  return {
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
    ...(thinking.length > 0 ? { thinking } : {}),
  };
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

/** Pi's estimate for a tool result of `text`. */
function estimateTokens(text: string): number {
  return estimatePiTokens({
    role: "toolResult",
    content: [{ type: "text", text }],
  } as never);
}

/** What the model is told the harness does with its context, or undefined when it does nothing. */
export function contextNote(
  config: RecipeContextConfig,
  offload: { folder: string; model?: string; contextFolder?: string } = {
    folder: `outputs/${OFFLOAD_FOLDER}`,
  },
): string | undefined {
  const contextFolder = offload.contextFolder ?? CONTEXT_FOLDER;
  const lines: string[] = [];
  if (config.offload) {
    const { maxResultTokens, keepTokens } = offloadLimits(
      config.offload,
      offload.model,
    );
    if (config.offload.mode === "auto") {
      lines.push(
        `Send any output you expect to be large straight to a file in ${offload.folder}/ (for example \`command > ${offload.folder}/name.txt 2>&1\`), ` +
          "then read only what you need with head, tail, grep or sed -n. Files you write there are yours to keep or delete.",
      );
    }
    lines.push(
      `A tool result above about ${maxResultTokens} tokens is saved in full to a file in ${offload.folder}/, ` +
        `and your context keeps about ${keepTokens} tokens of its start and end with the file's path between them. ` +
        "Search or page through the file for the rest. A file saved this way is deleted once your context no longer mentions its path.",
    );
  }
  if (config.editing === "transcript") {
    lines.push(
      `Your editable context is stored in ${contextFolder}/${TRANSCRIPT_FILE}. The framework writes it after every turn. ` +
        "You can edit it to remove or shorten anything; if the file changes, your version is what gets sent next. " +
        'Keep each item\'s "id" on the items you keep; a new item without an id takes the place of the items you removed just before it.',
    );
  }
  if (config.editing === "files") {
    lines.push(
      `Your context is in ${contextFolder}/, one plain-text file per entry, listed in ${contextFolder}/index.md and rewritten before every request. ` +
        "You can shorten an entry by editing its file, or drop it by emptying the file, with your file tools; changes apply from your next turn. " +
        "An assistant entry's file ends with one [call ...] line per tool call: emptying that entry's file and its calls' result files removes the calls too. " +
        "A new file you add there is added to your context as a note, then listed like any entry." +
        (config.meter
          ? ` The meter's status lines are collected in ${contextFolder}/${METER_FILE}, not one file each.`
          : ""),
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
      "Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. " +
        "Your latest step can be shortened but not removed.",
    );
  }
  if (config.meter) {
    lines.push(
      "After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time.",
    );
  }
  return lines.length > 0 ? lines.join(" ") : undefined;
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

/** One message in the transcript file; `id` names the session entry it came from. */
type TranscriptItem = Message & { id?: string };

/** A transcript item the model may change: one entry's only message, of an editable kind. */
export interface WrittenItem {
  item: TranscriptItem;
  editable: boolean;
  /**
   * The thinking blocks left out of the file and put back on every edit: their
   * signatures, echoed into a tool result, read to the API as an attempt to
   * extract the model's reasoning, and it refused the request.
   */
  thinking?: Part[];
}

function withoutThinking(message: Message): {
  message: Message;
  thinking?: Part[];
} {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return { message };
  const thinking = (content as Part[]).filter((p) => p.type === "thinking");
  if (thinking.length === 0) return { message };
  return {
    message: {
      ...message,
      content: (content as Part[]).filter((p) => p.type !== "thinking"),
    } as Message,
    thinking,
  };
}

function withThinking(content: unknown, thinking: Part[] | undefined): unknown {
  if (!thinking) return content;
  const parts =
    typeof content === "string" ? [{ type: "text", text: content }] : content;
  return Array.isArray(parts) ? [...thinking, ...parts] : content;
}

export type TranscriptEdit = {
  targetId: string;
  replacement: { content: unknown } | null;
};

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Part[])
          .flatMap((part) =>
            part?.type === "text" && part.text ? [part.text] : [],
          )
          .join("\n")
      : "";

/**
 * The `context_edit`s that turn the transcript as written into the model's
 * version, or why the model's version cannot be applied. An item keeps its
 * entry by keeping its `id`; one left out is omitted; one whose content
 * changed is replaced. A new item, without an `id`, takes the place of an
 * entry removed just before it, keeping that entry's role: a user or
 * assistant one where there is one, as a tool result is sent only after its
 * call. A version whose edits Pi would drop for that reason is refused.
 */
export function transcriptEdits(
  written: WrittenItem[],
  items: unknown,
): { edits: TranscriptEdit[] } | { problem: string } {
  const problem = invalidTranscript(
    Array.isArray(items)
      ? items.map((item) => {
          if (!item || typeof item !== "object") return item;
          const { id: _id, ...message } = item as TranscriptItem;
          return message;
        })
      : items,
  );
  if (problem) return { problem };
  const byId = new Map(written.map((w, index) => [w.item.id, { ...w, index }]));
  const edits: TranscriptEdit[] = [];
  let next = 0;
  let added: string[] = [];
  const close = (until: number) => {
    const removed = written.slice(next, until);
    for (const gone of removed) {
      if (!gone.editable) return `${gone.item.id} cannot be removed`;
    }
    const host =
      removed.find((gone) => gone.item.role !== "toolResult") ?? removed[0];
    if (added.length > 0 && !host)
      return "a new item must stand where items were removed";
    removed.forEach((gone) =>
      edits.push({
        targetId: gone.item.id!,
        replacement:
          gone === host && added.length > 0
            ? { content: added.join("\n\n") }
            : null,
      }),
    );
    added = [];
    next = until + 1;
    return null;
  };
  for (const raw of items as TranscriptItem[]) {
    if (raw.id === undefined) {
      added.push(textOf(raw.content));
      continue;
    }
    const known = byId.get(raw.id);
    if (!known) return { problem: `unknown id ${raw.id}` };
    if (known.index < next)
      return { problem: `${raw.id} is out of order or repeated` };
    const failed = close(known.index);
    if (failed) return { problem: failed };
    const { id: _id, ...message } = raw;
    const { id: _written, ...before } = known.item;
    if (JSON.stringify(message) === JSON.stringify(before)) continue;
    if (!known.editable) return { problem: `${raw.id} cannot be edited` };
    if (message.role !== before.role)
      return { problem: `${raw.id} changed its role` };
    // Only content is saved, so a change elsewhere (a tool call id) would not reach the next request.
    const changed = [
      ...new Set([...Object.keys(message), ...Object.keys(before)]),
    ]
      .filter((key) => key !== "content")
      .filter(
        (key) =>
          JSON.stringify((message as Record<string, unknown>)[key]) !==
          JSON.stringify((before as Record<string, unknown>)[key]),
      );
    if (changed.length > 0)
      return {
        problem: `${raw.id} changed ${changed.join(", ")}: only content can be edited`,
      };
    edits.push({
      targetId: raw.id,
      replacement: { content: withThinking(message.content, known.thinking) },
    });
  }
  const failed = close(written.length);
  if (failed) return { problem: failed };
  const lost = unpairedReplacements(written, edits);
  return lost.length > 0
    ? {
        problem: `${lost.join(", ")} would be sent as a tool result with no call before it, and dropped: keep the call, or put the text where a user or assistant item was removed`,
      }
    : { edits };
}

/** Ids of the replaced entries that, once `edits` apply, are tool results without their call, which `pairedToolResults` drops. */
function unpairedReplacements(
  written: WrittenItem[],
  edits: TranscriptEdit[],
): string[] {
  const byTarget = new Map(edits.map((edit) => [edit.targetId, edit]));
  const effective = written.flatMap(({ item }) => {
    const edit = byTarget.get(item.id!);
    if (!edit) return [item];
    return edit.replacement
      ? [{ ...item, content: edit.replacement.content }]
      : [];
  });
  const kept = new Set(pairedToolResults(effective as Message[]) ?? effective);
  return effective.flatMap((item) =>
    !kept.has(item as Message) && byTarget.get(item.id!)?.replacement
      ? [item.id!]
      : [],
  );
}

type ProjectedEntry = {
  sourceEntry: { id: string; type: string; message?: { role?: string } };
  messages: unknown[];
};

/**
 * `messages` as transcript items, each naming the session entry Pi projected
 * it from. An entry is editable when it is a user, assistant or tool result
 * message or a custom message and gives one message; anything else, and a
 * message no entry gave, must stay as written.
 */
export function transcriptItems(
  messages: Message[],
  projected: readonly ProjectedEntry[],
): WrittenItem[] {
  const sources = projected.flatMap((entry) =>
    entry.messages.map((message) => ({
      key: JSON.stringify(message),
      entry: entry.sourceEntry,
      editable:
        entry.messages.length === 1 &&
        (entry.sourceEntry.type === "custom_message" ||
          (entry.sourceEntry.type === "message" &&
            ["user", "assistant", "toolResult"].includes(
              entry.sourceEntry.message?.role ?? "",
            ))),
    })),
  );
  let next = 0;
  return messages.map((message, index) => {
    const key = JSON.stringify(message);
    const at = sources.findIndex((s, i) => i >= next && s.key === key);
    const { message: shown, thinking } = withoutThinking(message);
    if (at < 0)
      return {
        item: { id: `fixed-${index}`, ...shown },
        editable: false,
        ...(thinking ? { thinking } : {}),
      };
    next = at + 1;
    return {
      item: { id: sources[at]!.entry.id, ...shown },
      editable: sources[at]!.editable,
      ...(thinking ? { thinking } : {}),
    };
  });
}

/** One entry's file under `editing: files`. */
export interface EntryFile {
  name: string;
  id: string;
  role: string;
  /** The file's content as written: the entry's text, then one marker line per tool call. */
  written: string;
  /** Whether the entry's content was a string rather than parts. */
  stringContent: boolean;
  /** The parts besides text (tool calls, thinking, images), kept on every edit. */
  keep: (Part & { id?: string })[];
  /** A tool result's call. */
  toolCallId?: string;
  /** An assistant entry's thinking blocks: never in the file, put back on every edit. */
  thinking?: Part[];
}

const CALL_MARKER = /^\[call ([^\]]+)\]/;

/** The marker line naming one tool call in an assistant entry's file. */
function callMarker(part: Part & { id?: string; name?: string }): string {
  const args =
    part.arguments === undefined ? "" : JSON.stringify(part.arguments);
  return `[call ${part.id}] ${part.name ?? "tool"} ${args.length > 200 ? `${args.slice(0, 200)}…` : args}`.trimEnd();
}

const METER_FILE = "meter.md";

function isMeter(item: TranscriptItem): boolean {
  return (item as { customType?: string }).customType === "context-meter";
}

/** The meter's status lines, in context order, for `meter.md`. */
export function meterLines(written: WrittenItem[]): string[] {
  return written
    .filter(({ item }) => isMeter(item))
    .map(({ item }) => textOf(item.content));
}

/** The editable items, as one file each, numbered by their place in the session; meter lines go to `meter.md` instead. */
export function entryFiles(
  written: WrittenItem[],
  ordinals?: ReadonlyMap<string, number>,
): EntryFile[] {
  let n = 0;
  return written.flatMap(({ item, editable, thinking }) => {
    if (!editable || !item.id || isMeter(item)) return [];
    n = Math.max(n + 1, ordinals?.get(item.id) ?? 0);
    const message = item as TranscriptItem & { toolName?: string };
    const parts = Array.isArray(message.content)
      ? (message.content as (Part & { id?: string; name?: string })[])
      : [];
    const keep = parts.filter((part) => part?.type !== "text");
    const calls = keep.filter((part) => part.type === "toolCall");
    const body = textOf(message.content);
    const tool =
      message.role === "toolResult" ? `-${message.toolName ?? "tool"}` : "";
    return [
      {
        name: `${String(n).padStart(4, "0")}-${message.role}${tool}.md`,
        id: item.id,
        role: message.role,
        written: [body, ...calls.map(callMarker)].filter(Boolean).join("\n"),
        stringContent: typeof message.content === "string",
        keep,
        ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
        ...(thinking ? { thinking } : {}),
      },
    ];
  });
}

/**
 * Each entry's place in the session, the meter left out: an entry file is
 * numbered by it, so an omission leaves a gap rather than renaming every file
 * after it, and a name the model read on an earlier turn still names the same
 * entry.
 */
function entryOrdinals(ctx: ExtensionContext): Map<string, number> {
  const ordinals = new Map<string, number>();
  for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
    const counted =
      entry.type === "custom_message"
        ? entry.customType !== "context-meter"
        : entry.type === "message" &&
          ["user", "assistant", "toolResult"].includes(entry.message.role);
    if (counted) ordinals.set(entry.id, ordinals.size + 1);
  }
  return ordinals;
}

/**
 * The files the model added to the folder since it was written, each to be
 * added to the context as a note; an empty one is ignored.
 */
function folderNotes(
  path: string,
  files: readonly EntryFile[],
): { name: string; text: string }[] {
  const known = new Set([...files.map((f) => f.name), "index.md", METER_FILE]);
  return readdirSync(path)
    .filter((name) => !known.has(name) && !name.startsWith("."))
    .filter((name) => statSync(join(path, name)).isFile())
    .sort()
    .map((name) => ({
      name,
      text: readFileSync(join(path, name), "utf8").trimEnd(),
    }))
    .filter((note) => note.text);
}

/** `index.md`: every entry's file, role and calls, size and a preview. */
export function entryIndex(files: EntryFile[]): string {
  const lines = files.map((file) => {
    const calls = file.keep
      .filter((part) => part.type === "toolCall")
      .map((part) => (part as { name?: string }).name ?? "tool");
    const lines = file.written.split("\n");
    const body = lines.filter((line) => !CALL_MARKER.test(line)).join(" ");
    const preview = body.trim() ? body : lines.join(" ");
    return `${file.name} | ${file.role}${calls.length ? ` (calls ${calls.join(", ")})` : ""} | ${file.written.length} chars | ${preview.replace(/\s+/g, " ").slice(0, PREVIEW_CHARS)}`;
  });
  return ["file | role | size | preview", ...lines].join("\n") + "\n";
}

/**
 * The `context_edit`s the model's changes to the entry files make. `read`
 * gives a file's content now, or undefined when it was deleted. A changed
 * file replaces its entry's text and keeps everything else; an emptied or
 * deleted one omits the entry, except that a tool result becomes
 * `[omitted]` and an assistant entry keeps its calls. A call goes, with its
 * result, only when its marker line is gone and its result emptied too.
 */
export function fileEdits(
  files: EntryFile[],
  read: (name: string) => string | undefined,
): TranscriptEdit[] {
  const now = new Map(files.map((file) => [file.name, read(file.name) ?? ""]));
  const emptied = (file: EntryFile) => now.get(file.name)!.trim() === "";
  const resultOf = new Map(
    files.flatMap((file) =>
      file.toolCallId ? [[file.toolCallId, file] as const] : [],
    ),
  );
  // Calls whose marker the model took out and whose result it emptied.
  const removed = new Set<string>();
  for (const file of files) {
    if (file.role !== "assistant") continue;
    const markers = new Set(
      now
        .get(file.name)!
        .split("\n")
        .flatMap((line) => CALL_MARKER.exec(line)?.[1] ?? []),
    );
    for (const part of file.keep) {
      if (part.type !== "toolCall" || !part.id || markers.has(part.id))
        continue;
      const result = resultOf.get(part.id);
      if (result && emptied(result)) removed.add(part.id);
    }
  }
  const edits: TranscriptEdit[] = [];
  for (const file of files) {
    const content = now.get(file.name)!;
    if (file.role === "toolResult") {
      if (file.toolCallId && removed.has(file.toolCallId)) {
        edits.push({ targetId: file.id, replacement: null });
      } else if (content !== file.written) {
        edits.push({
          targetId: file.id,
          replacement: {
            content: emptied(file)
              ? [{ type: "text", text: "[omitted]" }]
              : [{ type: "text", text: content }, ...file.keep],
          },
        });
      }
      continue;
    }
    const callsGone = file.keep.some(
      (part) => part.type === "toolCall" && part.id && removed.has(part.id),
    );
    if (content === file.written && !callsGone) continue;
    const body = content
      .split("\n")
      .filter((line) => !CALL_MARKER.test(line))
      .join("\n")
      .trim();
    const kept = file.keep.filter(
      (part) => !(part.type === "toolCall" && part.id && removed.has(part.id)),
    );
    const hasCalls = kept.some((part) => part.type === "toolCall");
    if (!body && !hasCalls) {
      edits.push({ targetId: file.id, replacement: null });
      continue;
    }
    const writtenBody = file.written
      .split("\n")
      .filter((line) => !CALL_MARKER.test(line))
      .join("\n")
      .trim();
    if (body === writtenBody && !callsGone) continue;
    edits.push({
      targetId: file.id,
      replacement: {
        content: withThinking(
          file.stringContent && kept.length === 0
            ? body
            : [...(body ? [{ type: "text", text: body }] : []), ...kept],
          file.thinking,
        ),
      },
    });
  }
  return edits;
}

/** The part of Pi's `before_agent_start` event the note writes to. */
interface SystemPromptNoteEvent {
  systemPromptOptions: { appendSystemPrompt?: string };
}

export interface ContextManagement {
  /** The `context` tool, for the host to register when `editing` is `tool`. */
  tool: ToolDefinition;
  /**
   * What the model is told about its context, added to the system prompt
   * by this module's own `before_agent_start` handler, or by a host that sets
   * `noteHook: false` and calls it from its own.
   */
  note: (event: SystemPromptNoteEvent, ctx: ExtensionContext) => void;
}

const sha = (body: string) => createHash("sha256").update(body).digest("hex");

/**
 * `session.context`: keeps what each turn re-sends small. The model edits
 * (`editing`), and a status line after each turn shows the cost of not doing
 * so (`meter`). Edits are Pi `context_edit`
 * entries, so the session file keeps the original messages.
 *
 * `config` is read when each hook runs, so one registration serves a host
 * that resolves its Recipe after extensions load. The `context` tool is
 * returned, not registered: the host registers and activates it when
 * `editing` is `tool`, so a Recipe that does not ask for it keeps the name.
 * The note telling the model what the harness does joins the system prompt from this
 * module's own `before_agent_start` handler unless `noteHook` is false.
 */
export function registerContextManagement(
  pi: ExtensionAPI,
  config: (ctx: ExtensionContext) => RecipeContextConfig | undefined,
  options: {
    noteHook?: boolean;
    /** The session's editable folder, relative to its working directory; `.context` by default. */
    folder?: (ctx: ExtensionContext) => string;
  } = {},
): ContextManagement {
  const folderOf = (ctx: ExtensionContext) =>
    options.folder?.(ctx) ?? CONTEXT_FOLDER;
  const entries: ContextEntry[] = [];
  /** Adds `added` once: a resumed session's turns are read from the session, and a turn's end may name them again. */
  const addEntry = (added: ContextEntry) => {
    if (!entries.some((e) => e.id === added.id)) entries.push(added);
  };
  const queued: { targetId: string; text: string | null }[] = [];
  const totals = {
    input: 0,
    cached: 0,
    output: 0,
    cost: 0,
    context: 0,
    started: Date.now(),
  };
  let transcript: { sha: string; path: string; written: WrittenItem[] } = {
    sha: "",
    path: "",
    written: [],
  };
  // `editing: files`: the folder and the entry files written into it.
  let folder: { path: string; files: EntryFile[] } = { path: "", files: [] };
  // `offload`: the files this session wrote, and whether an edit or a
  // compaction since the last sweep may have dropped a mention of one.
  let offloads: OffloadManifest | undefined;
  let sweepPending = false;
  // The newest assistant entry in the context the model last saw.
  let lastSeenAssistant = "";

  // The model's changes to the transcript file, as session entries: its
  // edits, or a note saying why they were not applied.
  const transcriptDrafts = (shown: string): SessionBoundaryDraft[] => {
    let raw: string;
    try {
      raw = readFileSync(transcript.path, "utf8");
    } catch {
      return [];
    }
    if (!raw || sha(raw) === transcript.sha) return [];
    transcript.sha = sha(raw);
    let result: ReturnType<typeof transcriptEdits>;
    try {
      result = transcriptEdits(
        transcript.written,
        (JSON.parse(raw) as { items?: unknown }).items,
      );
    } catch (error) {
      result = { problem: (error as Error).message };
    }
    if ("problem" in result) {
      return [
        {
          type: "custom_message",
          customType: "context-transcript",
          content: `[harness] ${shown} was edited but not applied (${result.problem}); your context is unchanged.`,
          display: false,
        },
      ];
    }
    return result.edits.map((edit) => ({
      type: "context_edit" as const,
      targetId: edit.targetId,
      replacement: edit.replacement as never,
    }));
  };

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
    transcript = { sha: "", path: "", written: [] };
    folder = { path: "", files: [] };
    offloads = undefined;
    sweepPending = false;
    lastSeenAssistant = "";
    fromProjection(ctx);
  };

  // The entries Pi still sends: a resumed session's earlier turns are added,
  // and those a compaction took out are dropped, so the model is offered only
  // what it can still edit.
  const fromProjection = (ctx: ExtensionContext) => {
    const projection =
      ctx.sessionManager?.buildSessionProjection?.().entries ?? [];
    const live = new Set(projection.map((p) => p.sourceEntry.id));
    const kept = entries.filter((e) => live.has(e.id));
    entries.length = 0;
    entries.push(...kept);
    const pending = queued.filter((q) => live.has(q.targetId));
    queued.length = 0;
    queued.push(...pending);
    let turn = 0;
    for (const projected of projection) {
      const source = projected.sourceEntry;
      const message = projected.messages[0] as
        { role?: string; content?: unknown; toolName?: string } | undefined;
      if (source.type !== "message" || projected.messages.length !== 1)
        continue;
      if (message?.role === "assistant") {
        turn += 1;
        addEntry(
          entry(
            source.id,
            "assistant",
            text(message.content),
            turn,
            assistantParts(message.content),
          ),
        );
      } else if (message?.role === "toolResult") {
        addEntry(
          entry(source.id, "toolResult", text(message.content), turn, {
            ...(message.toolName ? { tool: message.toolName } : {}),
          }),
        );
      }
    }
  };

  const manifest = (current: RecipeContextConfig, ctx: ExtensionContext) => {
    if (!current.offload) return undefined;
    offloads ??= new OffloadManifest(
      offloadDir(ctx.cwd),
      sessionId ?? "session",
    );
    return offloads;
  };

  // Reads the context as it will next be sent; without a projection to read,
  // nothing can be shown unmentioned, so nothing is swept.
  const sweep = (current: RecipeContextConfig, ctx: ExtensionContext) => {
    sweepPending = false;
    const projection = ctx.sessionManager?.buildSessionProjection?.();
    if (!projection) return;
    manifest(current, ctx)?.sweep(JSON.stringify(projection.messages));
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

  const note = (event: SystemPromptNoteEvent, ctx: ExtensionContext) => {
    const current = config(ctx);
    if (current) forSession(ctx);
    // `auto` tells the model to redirect output into the folder, so it must exist before the first command.
    if (current?.offload?.mode === "auto")
      mkdirSync(offloadDir(ctx.cwd), { recursive: true });
    const content = current
      ? contextNote(current, {
          folder: shownPath(ctx.cwd, offloadDir(ctx.cwd)),
          contextFolder: folderOf(ctx),
          ...(ctx.model
            ? { model: `${ctx.model.provider}/${ctx.model.id}` }
            : {}),
        })
      : undefined;
    if (!content) return;
    const options = event.systemPromptOptions;
    options.appendSystemPrompt = [options.appendSystemPrompt, content]
      .filter(Boolean)
      .join("\n\n");
  };
  if (options.noteHook !== false) {
    pi.on("before_agent_start", (event, ctx) => {
      note(event, ctx);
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
    addEntry(
      entry(
        event.messageEntryId,
        "assistant",
        text(message.content),
        event.turnIndex,
        assistantParts(message.content),
      ),
    );
    event.toolResults.forEach((result, index) => {
      addEntry(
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

    const drafts: SessionBoundaryDraft[] = [];
    if (current.editing === "transcript" && transcript.sha) {
      drafts.push(...transcriptDrafts(`${folderOf(ctx)}/${TRANSCRIPT_FILE}`));
    }
    if (current.editing === "files" && folder.path) {
      const read = (name: string) => {
        const path = join(folder.path, name);
        return existsSync(path) ? readFileSync(path, "utf8") : undefined;
      };
      for (const edit of fileEdits(folder.files, read)) {
        drafts.push({
          type: "context_edit",
          targetId: edit.targetId,
          replacement: edit.replacement as never,
        });
      }
      for (const note of folderNotes(folder.path, folder.files)) {
        drafts.push({
          type: "custom_message",
          customType: "context-note",
          content: `[note: ${note.name}]\n${note.text}`,
          display: false,
        });
        rmSync(join(folder.path, note.name), { force: true });
      }
      // Read once: the next request rewrites the folder from the edited context.
      folder.files = [];
    }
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
        // A kept entry keeps its signed reasoning, as the transcript and file edits do.
        content =
          content.length === 0
            ? null
            : [...(target.thinking ?? []), ...content];
      }
      Object.assign(
        target,
        entry(target.id, target.role, edit.text ?? "", target.turn),
        {
          edited: true,
          tool: undefined,
          ...(target.toolCalls ? { toolCalls: target.toolCalls } : {}),
          ...(target.thinking ? { thinking: target.thinking } : {}),
        },
      );
      drafts.push({
        type: "context_edit",
        targetId: target.id,
        replacement: content === null ? null : ({ content } as never),
      });
    }
    const latest = keepLatestStep(
      drafts,
      new Set([lastSeenAssistant, event.messageEntryId]),
      (id) => resultIdsOf(ctx, id),
    );
    drafts.splice(0, drafts.length, ...latest.drafts);
    if (latest.kept) {
      drafts.push({
        type: "custom_message",
        customType: "context-latest-step",
        content:
          "[harness] The latest step was kept: it can be shortened but not removed.",
        display: false,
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
    if (drafts.some((draft) => draft.type === "context_edit"))
      sweepPending = true;
    if (drafts.length === 0) return undefined;
    return { entries: [...event.entries, ...drafts] };
  });

  pi.on("session_start", (_event, ctx) => {
    const current = config(ctx);
    if (!current?.offload) return;
    forSession(ctx);
    sweep(current, ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    const current = config(ctx);
    if (!current) return;
    forSession(ctx);
    fromProjection(ctx);
    if (current.offload) sweep(current, ctx);
  });

  // The editable transcript: written before each request, each item naming
  // the session entry it came from. The model's version is read back at the
  // end of its turn and saved as Pi `context_edit` entries, so Pi's own
  // projection sends it from then on and the session keeps every edit.
  pi.on("context", (event, ctx) => {
    const current = config(ctx);
    if (current && current.editing !== "off") {
      forSession(ctx);
      const assistants = (
        ctx.sessionManager?.buildSessionProjection?.().entries ?? []
      ).filter(
        (entry) =>
          entry.sourceEntry.type === "message" &&
          entry.sourceEntry.message.role === "assistant",
      );
      lastSeenAssistant = assistants.at(-1)?.sourceEntry.id ?? "";
    }
    if (current?.offload) {
      forSession(ctx);
      if (sweepPending) sweep(current, ctx);
    }
    if (current?.editing === "files") {
      forSession(ctx);
      const path = resolve(ctx.cwd, folderOf(ctx));
      mkdirSync(path, { recursive: true });
      // Every plain file goes, not only the last write's: an omission
      // renumbers the entries, and a file left behind would read as a note.
      for (const name of readdirSync(path)) {
        if (!name.startsWith(".") && statSync(join(path, name)).isFile())
          rmSync(join(path, name), { force: true });
      }
      const items = transcriptItems(
        event.messages as Message[],
        ctx.sessionManager?.buildSessionProjection?.().entries ?? [],
      );
      const files = entryFiles(items, entryOrdinals(ctx));
      for (const file of files)
        writeFileSync(join(path, file.name), file.written);
      writeFileSync(join(path, "index.md"), entryIndex(files));
      const meter = meterLines(items);
      if (meter.length)
        writeFileSync(join(path, METER_FILE), meter.join("\n") + "\n");
      folder = { path, files };
      return undefined;
    }
    if (current?.editing !== "transcript") return undefined;
    forSession(ctx);
    const path = resolve(ctx.cwd, folderOf(ctx), TRANSCRIPT_FILE);
    mkdirSync(dirname(path), { recursive: true });
    transcript.written = transcriptItems(
      event.messages as Message[],
      ctx.sessionManager?.buildSessionProjection?.().entries ?? [],
    );
    const raw = JSON.stringify(
      { items: transcript.written.map((w) => w.item) },
      null,
      1,
    );
    writeFileSync(path, raw);
    transcript.path = path;
    transcript.sha = sha(raw);
    return undefined;
  });

  // An edit or write to an entry file says it took, in its own result; a
  // large result is offloaded to a file, leaving its start, end and path.
  pi.on("tool_result", (event, ctx) => {
    const current = config(ctx);
    if (!current) return undefined;
    forSession(ctx);
    let content = event.content;
    if (
      current.editing === "files" &&
      folder.path &&
      editsEntryFile(event, ctx)
    )
      content = [
        ...content,
        {
          type: "text" as const,
          text: "Saved as a context edit; applies from your next turn.",
        },
      ];
    const offloaded = manifest(current, ctx);
    if (
      offloaded &&
      current.offload &&
      !namesOffloadedFile(event.input, ctx, offloaded.dir)
    ) {
      const model = ctx.model
        ? `${ctx.model.provider}/${ctx.model.id}`
        : undefined;
      const limits = offloadLimits(current.offload, model);
      const text = resultText(content);
      const cut =
        event.toolName === "bash"
          ? piTruncation(text, (event as { details?: unknown }).details)
          : undefined;
      const piFile =
        cut?.fullOutputPath && existsSync(cut.fullOutputPath)
          ? cut.fullOutputPath
          : undefined;
      const saved = piFile ? readFileSync(piFile, "utf8") : undefined;
      const full = cut ? `${saved ?? cut.kept}${cut.status}` : text;
      if (cut || estimateTokens(full) > limits.maxResultTokens) {
        const path = offloaded.write(event.toolCallId, full);
        if (piFile) rmSync(piFile, { force: true });
        content = offloadContent(
          content,
          full,
          limits.keepTokens * CHARS_PER_TOKEN,
          shownPath(ctx.cwd, path),
          cut !== undefined && saved === undefined,
        );
      }
    }
    return content === event.content ? undefined : { content };
  });

  const editsEntryFile = (
    event: { toolName: string; input: Record<string, unknown> },
    ctx: ExtensionContext,
  ) => {
    if (event.toolName !== "edit" && event.toolName !== "write") return false;
    const target = event.input.path;
    if (typeof target !== "string") return false;
    const path = resolve(ctx.cwd, target);
    return folder.files.some((file) => join(folder.path, file.name) === path);
  };

  return { tool, note };
}

/**
 * `drafts` without the edits that would omit a `kept` assistant entry, or a
 * result of its tool calls (`resultIdsOf`), so the entry stays paired; `kept`
 * says whether any were dropped. A replacement is left as it is.
 */
function keepLatestStep(
  drafts: SessionBoundaryDraft[],
  kept: ReadonlySet<string>,
  resultIdsOf: (assistantId: string) => string[],
): { drafts: SessionBoundaryDraft[]; kept: boolean } {
  const omits = (draft: SessionBoundaryDraft) =>
    draft.type === "context_edit" && draft.replacement === null;
  const refused = drafts.flatMap((draft) =>
    omits(draft) && kept.has((draft as { targetId: string }).targetId)
      ? [(draft as { targetId: string }).targetId]
      : [],
  );
  if (refused.length === 0) return { drafts, kept: false };
  const paired = new Set([...refused, ...refused.flatMap(resultIdsOf)]);
  return {
    drafts: drafts.filter(
      (draft) =>
        !(omits(draft) && paired.has((draft as { targetId: string }).targetId)),
    ),
    kept: true,
  };
}

/** The session entries holding the results of `assistantId`'s tool calls. */
function resultIdsOf(ctx: ExtensionContext, assistantId: string): string[] {
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  const assistant = branch.find((entry) => entry.id === assistantId);
  const content =
    assistant?.type === "message"
      ? (assistant.message as { content?: unknown }).content
      : undefined;
  if (!Array.isArray(content)) return [];
  const calls = new Set(
    (content as { type?: string; id?: string }[]).flatMap((part) =>
      part.type === "toolCall" && part.id ? [part.id] : [],
    ),
  );
  return branch.flatMap((entry) =>
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    calls.has(entry.message.toolCallId)
      ? [entry.id]
      : [],
  );
}

/** A call on a file in the offload folder, such as reading one back, whose result is not offloaded again. */
function namesOffloadedFile(
  input: Record<string, unknown>,
  ctx: ExtensionContext,
  dir: string,
): boolean {
  const target = input.path;
  if (typeof target !== "string") return false;
  return !relative(dir, resolve(ctx.cwd, target)).startsWith("..");
}

/**
 * Pi's projection keeps a tool result whose call a `context_edit` took out,
 * and the provider rejects the request; this last `context` handler drops
 * such results, for every agent, until Pi's projection does.
 */
function registerToolPairing(pi: ExtensionAPI): void {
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
  role?: string,
): ExtensionFactory[] {
  const config = resolveContextConfig(session?.context);
  return [
    (pi) => {
      if (config) {
        const { tool } = registerContextManagement(
          pi,
          () => config,
          role === "subagent" ? { folder: subagentContextFolder } : {},
        );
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
  /** Adds the note to the system prompt, from the host's `before_agent_start` handler after it sets the Recipe's prompt. */
  start(event: SystemPromptNoteEvent, ctx: ExtensionContext): void;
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
        (ctx) =>
          resolveContextConfig(
            load(pi, ctx.cwd)?.resolved.sessionConfig?.context,
          ),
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
    start(event, ctx) {
      installed?.management.note(event, ctx);
    },
  };
}
