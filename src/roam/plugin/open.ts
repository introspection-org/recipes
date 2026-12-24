// `introspection_open`: the Introspection CLI makes the link and, with `wait`, listens for the page's Return to agent.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import type { RequestId } from "@earendil-works/pi-roam/v1";
import { createIntrospectionOpenTool, introspectionCliError, introspectionOpenCliArgs } from "@introspection-ai/recipes/roam";
import { introspectionOpenAction, introspectionOpenDone, introspectionOpenFailed, parseIntrospectionOpenTarget } from "../../../dist/review.js";
import { OpenPage } from "./contract.ts";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const LINK = /https?:\/\/\S+/;

const WINDOWS = process.platform === "win32";

/** Stops a CLI run and what it started: npm's `introspection` is a launcher that doesn't pass a signal on. */
function stop({ pid, exitCode, signalCode }: ChildProcess) {
	if (pid === undefined || exitCode !== null || signalCode !== null) return;
	try {
		if (WINDOWS) spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true });
		else process.kill(-pid);
	} catch {
		// It ended first.
	}
}

/** One CLI run: its link once printed, and how it ended. */
function runCli(args: readonly string[]) {
	const child: ChildProcess = spawn(process.env.INTROSPECTION_CLI?.trim() || "introspection", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !WINDOWS });
	let said = "";
	let problem = "";
	const ended = new Promise<{ error?: string }>((resolve) => {
		child.once("error", (error: NodeJS.ErrnoException) =>
			resolve({ error: error.code === "ENOENT" ? "the Introspection CLI is not installed on the computer running Roam" : error.message }));
		child.once("close", (code) => resolve(code === 0 ? {} : { error: introspectionCliError(problem) || `exit code ${code}` }));
	});
	const url = new Promise<string | undefined>((resolve) => {
		const read = (chunk: Buffer) => {
			said = (said + chunk.toString("utf8")).slice(-8192);
			// Whole only once something follows it.
			const link = said.match(new RegExp(`${LINK.source}(?=\\s)`))?.[0];
			if (link) resolve(link);
		};
		child.stdout?.on("data", read);
		child.stderr?.on("data", (chunk: Buffer) => {
			problem = (problem + chunk.toString("utf8")).slice(-8192);
			read(chunk);
		});
		void ended.then(() => resolve(said.match(LINK)?.[0]));
	});
	return { url, ended, stop: () => stop(child) };
}

type AnswerTo = (type: typeof OpenPage, input: { action: string; url?: string }, why: string, api: any, context: any) => Promise<{ parked: any } | { status: string }>;

/**
 * `answerTo` raises a request and parks on it; `withdraw` takes one back, which wakes the call parked on it. `waiting` is
 * told how many CLI runs wait: Roam stops a worker whose calls are all parked, and the end of a run would go unheard.
 */
export function openTool(answerTo: AnswerTo, withdraw: (request: RequestId) => void, waiting: (runs: number) => void) {
	const { description, parameters } = createIntrospectionOpenTool();
	/** The CLI runs still waiting for their page, and what those that ended said, by request. */
	const running = new Map<string, ReturnType<typeof runCli>>();
	const came = new Map<string, { error?: string }>();
	return {
		name: "introspection_open",
		// A terminal goes on once a page opens; here the CLI waits for its Return to agent, as for a connection.
		description: description.replace(/^A runtime, task, training or issue page .*$/m, "On a runtime, task, training or issue page the person has nothing to finish: with wait: true it answers `Answer: returned` once they choose Return to agent there."),
		parameters: parameters as any,
		direct: true as const,
		scope: "main" as const,
		replay: "safe" as const,
		executionMode: "sequential" as const,
		async execute(args: any, api: any, context: any) {
			const target = parseIntrospectionOpenTarget(args.target);
			if (target === null) return { ...text("introspection_open needs a target with its kind's fields filled in. An issue is an Introspection one, by its handle or id."), isError: true };
			const action = introspectionOpenAction(target);
			const reason = args.reason?.trim() || action;
			const failed = (error: string) => ({ ...text(`Nothing was opened: ${error}. Tell the user, and what to do about it.`), isError: true });
			if (args.wait !== true) {
				const command = introspectionOpenCliArgs(target, false);
				if (command === null) return text(`There is no link for this. Ask the user in your reply to ${action.toLowerCase()} in the Introspection dashboard.`);
				const run = runCli([...command, "--print"]);
				const [url, { error }] = await Promise.all([run.url, run.ended]);
				if (error !== undefined || url === undefined) return failed(error ?? "the Introspection CLI gave no link");
				return { ...text(`The user has a link to it (${action}). Nothing paused: don't assume they opened it or did anything; check the state before relying on it.`), details: { action, reason, url } };
			}
			let request: RequestId | undefined = await api.memo("asked", context);
			if (request === undefined) {
				const command = introspectionOpenCliArgs(target, true);
				// Without a command (an admin's own set-up page) the person finds it, and says when they are done.
				const run = command === null ? undefined : runCli(command[0] === "open" ? [...command, "--print"] : command);
				const url = await run?.url;
				if (run !== undefined && url === undefined) return failed((await run.ended).error ?? "the Introspection CLI gave no link");
				const input = await api.memo("input", { action, ...(url ? { url } : {}) }, context);
				const asked = await answerTo(OpenPage, input, reason, api, context);
				const raised: RequestId = await api.memo("asked", context);
				if (run !== undefined) {
					running.set(raised, run);
					waiting(running.size);
					void run.ended.then((end) => {
						if (!running.delete(raised)) return;
						waiting(running.size);
						came.set(raised, end);
						withdraw(raised);
					});
				}
				if ("parked" in asked) return asked.parked;
				request = raised;
			}
			const asked = await answerTo(OpenPage, await api.memo("input", context), reason, api, context);
			if ("parked" in asked) return asked.parked;
			const run = running.get(request);
			if (running.delete(request)) waiting(running.size);
			run?.stop();
			const end = came.get(request);
			came.delete(request);
			if (end !== undefined) return text(`Answer: ${end.error === undefined ? introspectionOpenDone(target) : introspectionOpenFailed(end.error)}`);
			if (asked.status === "resolved") return text(`Answer: ${introspectionOpenDone(target)}`);
			if (asked.status === "declined") return text("User declined. Proceed without it.");
			return text("This ended without an answer: the user may or may not have finished it. Check the state before relying on it.");
		},
	};
}
