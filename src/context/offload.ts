import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

import { outputsDir } from "../outputs.js";

export const OFFLOAD_FOLDER = ".tool-outputs";
export const OFFLOAD_MANIFEST = ".manifest.json";
/** One JSON line per sweep: when, the session, and the files kept, deleted and already gone. */
export const OFFLOAD_SWEEP_LOG = ".sweep.log";
/** Sweeps in a row a file may go unmentioned before it is deleted. */
const OFFLOAD_GRACE = 2;

type Part = { type: string; text?: string };

/** Where offloaded results go: `.tool-outputs` in the outputs folder. */
export function offloadDir(cwd: string, env?: NodeJS.ProcessEnv): string {
  return join(outputsDir(cwd, env), OFFLOAD_FOLDER);
}

/** A tool call's file: its id, safe as a file name. */
export function offloadFileName(toolCallId: string): string {
  return `${toolCallId.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+/, "_")}.txt`;
}

/** `path` as the model should use it: relative to `cwd` when under it. */
export function shownPath(cwd: string, path: string): string {
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

/** The line between an offloaded result's start and end. */
export function offloadPointer(
  shown: string,
  chars: number,
  partial = false,
): string {
  const what = partial
    ? `the last ${chars.toLocaleString("en-US")} chars of the output (the shell kept no more)`
    : `full output (${chars.toLocaleString("en-US")} chars)`;
  return `[… ${what} saved to ${shown}; this shows its start and end, so search or page through the file for the rest …]`;
}

/** `text`'s first and last `keepChars` (half each), cut at line ends when one is near. */
export function headAndTail(
  text: string,
  keepChars: number,
): { head: string; tail: string } {
  const half = Math.floor(keepChars / 2);
  let head = text.slice(0, half);
  const headBreak = head.lastIndexOf("\n");
  if (headBreak >= half / 2) head = head.slice(0, headBreak);
  let tail = text.slice(Math.max(text.length - (keepChars - half), half));
  const tailBreak = tail.indexOf("\n");
  if (tailBreak >= 0 && tailBreak < tail.length / 2)
    tail = tail.slice(tailBreak + 1);
  return { head, tail };
}

/** Text parts joined; the measure of a result. */
export function resultText(content: readonly Part[]): string {
  return content
    .flatMap((part) =>
      part.type === "text" && part.text !== undefined ? [part.text] : [],
    )
    .join("\n");
}

const PI_TRUNCATION_NOTE =
  /\n\n\[Showing (?:last|lines) [^\n]*?(?:Full output: (\S+)|Could not save the full output: [^\n]*)\]/;

/**
 * A bash result Pi cut to its tail: the output it kept, the status after its
 * note (an exit code), and the file it saved the whole output to. Only Pi's
 * own `details` say a result was cut and where its output went; the note in
 * the text is matched only to split it off, since command output can print
 * one too. Undefined when Pi did not cut it.
 */
export function piTruncation(
  text: string,
  details: unknown,
): { kept: string; status: string; fullOutputPath?: string } | undefined {
  const fromDetails = details as
    | { truncation?: { truncated?: boolean }; fullOutputPath?: string }
    | undefined;
  if (fromDetails?.truncation?.truncated !== true) return undefined;
  // Pi appends its note after the output, so the last match is Pi's.
  const notes = [...text.matchAll(new RegExp(PI_TRUNCATION_NOTE, "g"))];
  const note = notes.at(-1);
  const fullOutputPath = fromDetails.fullOutputPath;
  return {
    kept: note ? text.slice(0, note.index) : text,
    status: note ? text.slice(note.index! + note[0].length) : "",
    ...(typeof fullOutputPath === "string" && isPiTempOutput(fullOutputPath)
      ? { fullOutputPath }
      : {}),
  };
}

/** A file Pi's bash tool writes its full output to: `pi-bash-*.log` directly in the system temp folder. */
function isPiTempOutput(path: string): boolean {
  return (
    isAbsolute(path) &&
    dirname(path) === tmpdir() &&
    /^pi-bash-[0-9a-f]+\.log$/.test(basename(path))
  );
}

/**
 * `content` with its text replaced by its start, the pointer and its end;
 * non-text parts (images) are kept. `partial` says the full text was not
 * available, only what the tool kept.
 */
export function offloadContent<T extends Part>(
  content: readonly T[],
  full: string,
  keepChars: number,
  shown: string,
  partial = false,
): (T | { type: "text"; text: string })[] {
  const { head, tail } = headAndTail(full, keepChars);
  return [
    {
      type: "text" as const,
      text: [head, offloadPointer(shown, full.length, partial), tail].join(
        "\n",
      ),
    },
    ...content.filter((part) => part.type !== "text"),
  ];
}

/**
 * The files `context` no longer keeps: a file is mentioned when its
 * `.tool-outputs/<name>` appears anywhere in it, which resets its count;
 * otherwise its count goes up, and at `grace` it is removed.
 */
export function sweepOffloads(
  owned: ReadonlyMap<string, number>,
  context: string,
  grace: number = OFFLOAD_GRACE,
): { kept: Map<string, number>; removed: string[] } {
  const kept = new Map<string, number>();
  const removed: string[] = [];
  for (const [name, misses] of owned) {
    if (context.includes(`${OFFLOAD_FOLDER}/${name}`)) kept.set(name, 0);
    else if (misses + 1 >= grace) removed.push(name);
    else kept.set(name, misses + 1);
  }
  return { kept, removed };
}

type ManifestFile = {
  files: Record<string, { session: string; misses: number }>;
};

function readManifest(dir: string): ManifestFile {
  const path = join(dir, OFFLOAD_MANIFEST);
  if (!existsSync(path)) return { files: {} };
  const parsed = JSON.parse(
    readFileSync(path, "utf8"),
  ) as Partial<ManifestFile>;
  return { files: parsed.files ?? {} };
}

/**
 * The files one session offloaded, kept in `.manifest.json` beside them so a
 * resumed session finds its own; other sessions' entries are left alone.
 */
export class OffloadManifest {
  readonly files = new Map<string, number>();

  constructor(
    readonly dir: string,
    readonly session: string,
  ) {
    for (const [name, entry] of Object.entries(readManifest(dir).files)) {
      if (entry.session === session) this.files.set(name, entry.misses);
    }
  }

  /** Writes `full` to the session's file for `toolCallId`, and records it. */
  write(toolCallId: string, full: string): string {
    mkdirSync(this.dir, { recursive: true });
    const name = offloadFileName(toolCallId);
    writeFileSync(join(this.dir, name), full);
    this.files.set(name, 0);
    this.save();
    return join(this.dir, name);
  }

  /**
   * Sweeps against `context`, deleting only files this manifest holds; an
   * entry whose file is already gone is dropped. Logs each sweep.
   */
  sweep(context: string, now: Date = new Date()): string[] {
    if (this.files.size === 0) return [];
    const gone = [...this.files.keys()].filter(
      (name) => !existsSync(join(this.dir, name)),
    );
    for (const name of gone) this.files.delete(name);
    const { kept, removed } = sweepOffloads(this.files, context);
    for (const name of removed) rmSync(join(this.dir, name), { force: true });
    this.files.clear();
    for (const [name, misses] of kept) this.files.set(name, misses);
    this.save();
    appendFileSync(
      join(this.dir, OFFLOAD_SWEEP_LOG),
      `${JSON.stringify({
        at: now.toISOString(),
        session: this.session,
        kept: [...kept.keys()],
        deleted: removed,
        gone,
      })}\n`,
    );
    return removed;
  }

  private save(): void {
    mkdirSync(this.dir, { recursive: true });
    const others = Object.entries(readManifest(this.dir).files).filter(
      ([, entry]) => entry.session !== this.session,
    );
    const files = Object.fromEntries([
      ...others,
      ...[...this.files].map(([name, misses]) => [
        name,
        { session: this.session, misses },
      ]),
    ]);
    writeFileSync(
      join(this.dir, OFFLOAD_MANIFEST),
      `${JSON.stringify({ files }, null, 1)}\n`,
    );
  }
}
