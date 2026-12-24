import path from "node:path";
import { bool, int, obj, opt, str } from "@earendil-works/pi-roam/v1";

// Pi's `grep`, `find` and `ls`, which Roam doesn't have. Pi's own search only the computer they run on, and their
// package isn't installed for a Roam plugin. These use the session's environment, so they work where its `read` does.

const MAX_BYTES = 50 * 1024;
const MAX_LINE = 500;
/** Files given to one search command, so its arguments stay within every system's limit. */
const FILES_PER_COMMAND = 200;

const place = opt(str());
const max = opt(int({ min: 1 }));

function ok<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
	if (!result.ok) throw result.error;
	return result.value;
}

/** The lines up to `limit` and the size cap, and a note of what was cut. */
function lines(all: readonly string[], limit: number, none: string, cut = false) {
	const kept: string[] = [];
	let bytes = 0;
	for (const line of all.slice(0, limit)) {
		const short = line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}... [truncated]` : line;
		bytes += Buffer.byteLength(short) + 1;
		if (bytes > MAX_BYTES) break;
		kept.push(short);
	}
	const notes = [
		...(kept.length < all.length ? [`Only the first ${kept.length} lines are shown.`] : []),
		...(cut ? ["The folder has more files than were searched. Search a smaller one."] : []),
	];
	const body = kept.length ? kept.join("\n") : none;
	return { output: [{ type: "text" as const, text: notes.length ? `${body}\n\n[${notes.join(" ")}]` : body }] };
}

/** Whether a file matches a glob as Pi reads one: without a slash, by name at any depth. Names starting with a dot match too. */
export function matches(file: string, glob: string): boolean {
	const pattern = glob.replace(/^(?:\.\/)+/, "");
	// Node's globs skip dotfiles, so a name's leading dot becomes a character `*` matches, on both sides.
	const marked = (value: string, before: RegExp) => value.replace(before, "$1\u{E000}");
	// A set that lists a dot, such as `[.]` or `[!.]`, lists that character too.
	const sets = pattern.replace(/(?<!\\)\[([!^]?)([^\]/]*\.[^\]/]*)\]/g, "[$1\u{E000}$2]");
	const name = pattern.includes("/") ? file : path.posix.basename(file);
	return path.posix.matchesGlob(marked(name, /(^|\/)\.(?!\.?(?:\/|$))/g), marked(sets, /(^|[/{,])\.(?!\.?(?:\/|$))/g));
}

/** The files below `at` that git doesn't ignore, or `at` itself. */
async function filesAt(at: string | undefined, { env }: any, context: any) {
	const target: string = ok(await env.absolutePath(at ?? ".", context));
	const info: any = ok(await env.fileInfo(ok(await env.canonicalPath(target, context)), context));
	if (info.kind !== "directory") return { dir: path.dirname(info.path), files: [path.basename(info.path)], cut: false };
	if (env.listFiles === undefined) throw new Error("This computer cannot list files for a search.");
	const listing: any = ok(await env.listFiles(info.path, undefined, context));
	return { dir: info.path as string, files: listing.entries.filter((e: any) => e.kind === "file").map((e: any) => e.path) as string[], cut: listing.truncated as boolean };
}

const grep = {
	name: "grep",
	description: "Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Shows up to 100 matches unless `limit` says otherwise.",
	parameters: obj({ pattern: str(), path: place, glob: place, ignoreCase: opt(bool()), literal: opt(bool()), context: opt(int({ min: 0 })), limit: max }),
	direct: true as const,
	async execute(args: any, api: any, context: any) {
		const { dir, files, cut } = await filesAt(args.path, api, context);
		const wanted = args.glob === undefined ? files : files.filter((file) => matches(file, args.glob));
		const around: number = args.context ?? 0;
		const limit = (args.limit ?? 100) * (1 + 2 * around);
		// One match past the limit in a file is enough to say there are more.
		const flags = ["-n", "-H", "-m", String((args.limit ?? 100) + 1), ...(args.ignoreCase ? ["-i"] : []), ...(args.literal ? ["-F"] : []), ...(around ? ["-C", String(around)] : [])];
		const programs = [
			["rg", "--no-config", "--no-heading", "--color=never", "--sort=path", ...flags],
			// Every macOS and Linux has this one. `-I` skips binary files, as ripgrep does.
			["grep", "-I", ...(args.literal ? [] : ["-E"]), ...flags],
		];
		const found: string[] = [];
		for (let at = 0; at < wanted.length && found.length <= limit; at += FILES_PER_COMMAND) {
			let rest = "";
			let errors = "";
			const before = found.length;
			const take = (chunk: string) => {
				const whole = (rest + chunk).split("\n");
				rest = whole.pop()!;
				for (const line of whole) {
					if (found.length > limit) return;
					if (line) found.push(line.replace(/^\.\//, ""));
				}
			};
			const run = (program: string[]) =>
				api.env.exec(
					[...program, "-e", args.pattern, "--", ...wanted.slice(at, at + FILES_PER_COMMAND).map((file) => `./${file}`)],
					{
						cwd: dir,
						onOutput: (chunk: string, _context: unknown, { stream }: any) => {
							if (stream === "stderr") errors = (errors + chunk).slice(0, 4096);
							else take(chunk);
						},
					},
					context,
				);
			let result = await run(programs[0]!);
			if (!result.ok && result.error.code === "spawn_error" && programs.length > 1) {
				programs.shift();
				result = await run(programs[0]!);
			}
			take("\n");
			// 1 is no match; 2 with output is a file it couldn't read.
			if ((ok(result) as any).exitCode > 1 && found.length === before) throw new Error(errors.trim() || "The search failed.");
		}
		return lines(found, limit, "No matches found", cut);
	},
};

const find = {
	name: "find",
	description: "Search for files by glob pattern, such as `*.ts` or `src/**/*.ts`. Returns paths relative to the search directory. Respects .gitignore. Shows up to 1000 unless `limit` says otherwise.",
	parameters: obj({ pattern: str(), path: place, limit: max }),
	direct: true as const,
	async execute(args: any, api: any, context: any) {
		const { files, cut } = await filesAt(args.path, api, context);
		return lines(files.filter((file) => matches(file, args.pattern)), args.limit ?? 1000, "No files found matching pattern", cut);
	},
};

const ls = {
	name: "ls",
	description: "List directory contents, sorted, with '/' after directories. Includes dotfiles. Shows up to 500 unless `limit` says otherwise.",
	parameters: obj({ path: place, limit: max }),
	direct: true as const,
	async execute(args: any, { env }: any, context: any) {
		const entries: any[] = ok(await env.listDir(ok(await env.absolutePath(args.path ?? ".", context)), context));
		const names = entries.map(({ name, kind }) => (kind === "directory" ? `${name}/` : name));
		return lines(names.sort((a, b) => a.localeCompare(b)), args.limit ?? 500, "(empty directory)");
	},
};

export const searchTools = [grep, find, ls];
