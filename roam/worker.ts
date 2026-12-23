import { contribute, defineFacet, method, type Static, until, withTicks } from "@earendil-works/pi-roam/v1";
import {
	admitBySessionAccess, chord, GenerationTask, hook, raiseAsAgents, RequestSettled, ToolTask, UsageDoc, withRequestInvocation,
} from "@earendil-works/pi-roam/v1/worker";
import { againAll, againWhen, SessionHarness, SessionSettings, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { AskQuestions, Questions, RecipeKind, ReviewArtifacts, RecipeStep, StepValue } from "./contract.ts";
import { recipesPlugin } from "./plugin.ts";
import { searchTools } from "./search.ts";
import { advance, elapsed, type LoadedRecipe, loadRecipe, positionOf, SKILL_READ_TOOLS, stepState, usageParts, wholeSkillRead } from "@introspection-ai/recipes/roam";
import { arr, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type ArtifactReview, formatReviews, MAX_REVIEW_ITEMS, reviewInterruptItems, type ReviewInterruptItem, reviewSource,
} from "../dist/review.js";
import { createHash } from "node:crypto";

const Step = recipesPlugin.local("step-now", {
	version: 1,
	params: {},
	members: { step: StepValue, move: method(StepValue) },
});

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
const SPAWN = "pi__subagents__tools__spawn";

export default defineFacet((host) => {
	host.serve(Step, (_params, self) => {
		const step = self.writable<Static<typeof StepValue>>(null);
		return { step: self.derive([step], ([value]) => value), move: async (value: Static<typeof StepValue>) => {
			step.set(value);
			return null;
		} } as any;
	});
	host.serve(RecipeStep, (_params, _principal, _admitted, self) => ({ step: () => self.get(Step, {}).step }), {
		admit: admitBySessionAccess(RecipeStep),
	});
	const loaded = new Map<string, LoadedRecipe | string>();
	contribute(host, recipesPlugin.id("recipe"), (self) => {
		const arrived = self.writable("");
		const harness = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		const now = self.get(Step, {});
		// A new worker has no step yet, so it takes it from the conversation as soon as the Recipe has loaded.
		self.on(arrived, async (_, ctx) => {
			const recipe = [...loaded.values()].at(-1);
			if (recipe === undefined || typeof recipe === "string") return;
			const open: any = await until(harness, (value) => value !== undefined, ctx);
			const { main }: any = await until(settings, (value: any) => value?.known === true, ctx);
			const conversation = await open.durable.conversation(conversationId(main), ctx);
			const at = conversation && (await position(conversation, recipe, ctx));
			if (at?.step) await now.move(stepValue(at, recipe), ctx);
		});
		const show = showTool(async (conversation, context) => harness.value?.location(conversationKey(conversation), context));
		thingHarness(self, RecipeKind, (things) => {
			const read = things.map(({ ref }) => withTicks(ref, "read")).findLast((ref) => ref !== undefined);
			if (read === undefined) return {};
			const folder = read.folder.value;
			const recipe = loaded.get(folder);
			if (recipe === undefined) {
				const settle = (it: LoadedRecipe | string) => (loaded.set(folder, it), arrived.set(`${arrived.value}+`));
				if (folder) void loadRecipe(folder).then(settle, (error: Error) => settle(error.message));
				return { hooks: [ownSkillsOnly], again: againAll(againWhen([read.folder], (v) => v), againWhen([arrived], (v) => v)) };
			}
			if (typeof recipe === "string") {
				return {
					hooks: [ownSkillsOnly],
					prompt: [{ key: "recipe", render: () => `The Recipe at ${folder} did not load. Tell the user: ${recipe}` }],
					again: againWhen([read.folder], (v) => v),
				};
			}
			return {
				prompt: [
					{ key: "recipe", render: ({ agent }) => (isMain(agent) ? recipe.agent.systemPromptOverride("") : undefined) },
					{ key: "recipe_skills", render: ({ agent }) => (isMain(agent) ? skillList(recipe.skills) : undefined) },
					{
						key: "recipe_missing",
						render: ({ agent }) => (isMain(agent) && recipe.skipped.length ? `Not available in Roam yet; say so if you need one:\n${recipe.skipped.join("\n")}` : undefined),
					},
				],
				tools: [
					ask,
					...[show, review].filter(({ name }) => recipe.agent.tools.includes(name)),
					...searchTools.filter(({ name }) => recipe.agent.tools.includes(name)),
					...[show, ...searchTools].filter(({ name }) => !recipe.agent.tools.includes(name) && [...recipe.subagents.values()].some(({ tools }) => tools.includes(name))).map(subagentsOnly),
					...recipe.tools.map(wrapped),
					...recipe.subagentTools.map((tool) => subagentsOnly(wrapped(tool))),
					agentTool(recipe),
				] as any[],
				hooks: [ownSkillsOnly, track(recipe)],
				again: againAll(againWhen([read.folder], (v) => v), againWhen([arrived], (v) => v)),
			};
		});
	});
});

/** Whether this is the main agent and not a subagent, which Roam never gives a `scope: "main"` tool. A subagent gets its own instructions and skills with its task. */
const isMain = (agent: { tools: readonly { name: string }[] }) => agent.tools.some(({ name }) => name === "agent");

const skillList = (skills: readonly string[]) => (skills.length ? `Read a skill's file before doing its step.\n${skills.join("\n")}` : undefined);

/** Leaves Roam's own list of the skills it finds on this computer out of each request: a Recipe sees only its own. */
const ownSkillsOnly = hook(GenerationTask, {
	beforeRequest: ({ messages }) => ({
		messages: messages.map((message) => {
			if (message.role !== "system" || message.sections?.skills === undefined) return message;
			const { skills: _, ...sections } = message.sections;
			return { ...message, sections };
		}),
	}),
});

/** `ask_user_question`: raises once, parks, and answers as its own result. */
const ask = {
	name: "ask_user_question",
	description: "Ask the user one to four multiple-choice questions and wait for the answers.",
	parameters: obj({ questions: Questions }),
	direct: true as const,
	scope: "main" as const,
	replay: "safe" as const,
	executionMode: "sequential" as const,
	async execute(args: { questions: Static<typeof Questions> }, api: any, context: any) {
		const { questions } = args;
		const asked = await answerTo(AskQuestions, { questions }, "The agent needs a decision.", api, context);
		if ("parked" in asked) return asked.parked;
		const { status, result } = asked;
		if (status === "declined") return text("User declined to answer. Proceed with your best judgment.");
		if (status !== "resolved") return text("Nobody answered. Don't assume an answer.");
		const said = result.reply ? [`The user responded: ${result.reply}`] : [];
		const picked = questions.filter((q) => !result.reply || result.answers[q.header]?.length);
		return text([...picked.map((q) => `${q.header}: ${result.answers[q.header]?.join(", ") || "(no answer)"}`), ...said].join("\n"));
	},
};

/** Raises `type` once for this call and parks on it; once woken, answers how it settled. */
async function answerTo(type: any, input: any, why: string, api: any, context: any): Promise<{ parked: any } | { status: string; result: any }> {
	const asked = await api.memo("asked", context);
	const settled = asked && (await api.readSignal(RequestSettled, asked, context));
	if (settled?.kind === "value") return settled.value;
	const { request } = await raiseAsAgents(type, { input, why }, withRequestInvocation(api, context));
	await api.memo("asked", request, context);
	return { parked: { kind: "sleep" as const, signals: [RequestSettled.key(request)] } };
}

/** A file under the conversation's folder on the machine it works on, through the call's own access; throws otherwise. */
async function fileHere(path: string, api: any, context: any): Promise<{ path: string; relative: string; bytes: () => Promise<Uint8Array> }> {
	const { env } = api;
	if (env === undefined) throw new Error("This conversation has no folder to read files from.");
	const ok = (result: any) => {
		if (!result.ok) throw new Error(`${path}: ${result.error.message}`);
		return result.value;
	};
	const root = ok(await env.canonicalPath(env.cwd, context));
	const real = ok(await env.canonicalPath(ok(await env.absolutePath(path, context)), context));
	if (!real.startsWith(`${root}/`)) throw new Error(`${path} is outside the working directory.`);
	return { path: real, relative: real.slice(root.length + 1), bytes: async () => ok(await env.readBinaryFile(real, context)) };
}

/** `show_artifact`: names the file for its card, which opens Roam's own File pane at it. */
const showTool = (locationOf: (conversation: any, context: any) => Promise<any>) => ({
	name: "show_artifact",
	description: "Show the user a file you wrote (a brief, a report, code) beside the conversation. Markdown is rendered.",
	parameters: obj({ path: str() }),
	direct: true as const,
	replay: "safe" as const,
	async execute({ path }: { path: string }, api: any, context: any) {
		const file = await fileHere(path, api, context);
		const location = await locationOf(api.conversationId, context);
		const details = { machine: location.machine, path: file.path, name: file.relative };
		// A page opens the file only for a call it saw running, and this one would end before the page draws it.
		await api.details(details, context);
		await new Promise((done) => setTimeout(done, 500));
		return {
			...text(`Opened ${file.relative} beside the conversation, for whoever is looking at it now. Anyone else can open it from its card.`),
			details,
		};
	},
});

/** `review_artifacts`: our review core over a Roam request, so the answer reads as it does in the CLI. */
const review = {
	name: "review_artifacts",
	description:
		"Ask the user to review markdown files you wrote, one decision per file: approve, or request changes. Record an approval only for a file the result says was approved. Change a file with changes requested, then review it again.",
	parameters: obj({
		title: str(),
		items: arr(obj({ path: str(), label: opt(str()), section: opt(str()) }), { min: 1, max: MAX_REVIEW_ITEMS }),
	}),
	direct: true as const,
	scope: "main" as const,
	replay: "safe" as const,
	executionMode: "sequential" as const,
	async execute(args: any, api: any, context: any) {
		// Read once: a later pass, after the answer, must describe the files the person saw.
		const items: ReviewInterruptItem[] = (await api.memo("items", context)) ?? (await api.memo("items", await reviewItems(args.items, api, context), context));
		const asked = await answerTo(ReviewArtifacts, { title: args.title, items }, "The agent needs these files reviewed.", api, context);
		if ("parked" in asked) return asked.parked;
		if (asked.status === "declined") return text("User dismissed the review. No file is approved.");
		if (asked.status !== "resolved") return text("Nobody reviewed the files. No file is approved.");
		const reviews = items.map(({ path, truncated }, index): ArtifactReview => {
			const given: ArtifactReview | undefined = asked.result.reviews[index];
			if (given?.path !== path || (truncated && given.decision === "approved")) return { path, decision: "not_reviewed", opened: given?.opened ?? false };
			return given;
		});
		return { ...text(formatReviews(reviews)), details: { reviews, files: items.map(({ path, sha256 }) => ({ path, sha256 })) } };
	},
};

async function reviewItems(asked: any[], api: any, context: any): Promise<ReviewInterruptItem[]> {
	const documents = await Promise.all(
		asked.map(async ({ path, label, section }) => {
			if (!/\.(md|markdown)$/i.test(path)) throw new Error(`${path} is not a markdown file.`);
			const file = await fileHere(path, api, context);
			const bytes = await file.bytes();
			return {
				path: file.relative,
				label: label?.trim() || file.relative,
				content: reviewSource(new TextDecoder().decode(bytes), section),
				sha256: createHash("sha256").update(bytes).digest("hex"),
			};
		}),
	);
	return reviewInterruptItems(documents, asked.map(({ section }) => section), new Map());
}

/** A Pi tool with no UI, unchanged behind Roam's tool shape. */
function wrapped(tool: LoadedRecipe["tools"][number]) {
	return {
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		direct: true as const,
		async execute(args: any, api: any, context: any) {
			const result = await tool.execute(api.callId, args, context.abortSignal, undefined, { hasUI: false } as never);
			return { output: result.content, ...(result.isError ? { isError: true } : {}) };
		},
	};
}

/** `tool`, refused to the main agent. Roam can keep a tool from subagents but not the reverse, so the main agent still sees it listed. */
function subagentsOnly(tool: { name: string; description: string; execute(args: any, api: any, context: any): Promise<any> }) {
	return {
		...tool,
		description: `Only for this Recipe's subagents; a call from the main agent is refused. ${tool.description}`,
		async execute(args: any, api: any, context: any) {
			const conversation: any = await api.commit((tx: any) => tx.conversation(api.conversationId), context);
			if (conversation?.owner === undefined) return { output: [{ type: "text", text: `${tool.name} is only for this Recipe's subagents.` }], isError: true };
			return tool.execute(args, api, context);
		},
	};
}

/** Our `agent` tool over Roam's subagents: one Durable conversation per run, parked meanwhile. `wait`, not `once`, which would take it off Roam's list. */
function agentTool(recipe: LoadedRecipe) {
	return {
		name: "agent",
		description: `Run one of this Recipe's agents: ${[...recipe.subagents.keys()].join(", ")}.`,
		parameters: obj({ agent: str(), task: str() }),
		direct: true as const,
		scope: "main" as const,
		replay: "safe" as const,
		async execute(args: any, api: any, context: any) {
			const definition = recipe.subagents.get(args.agent);
			if (definition === undefined) return { ...text(`No agent named ${args.agent}.`), isError: true };
			const task = [definition.instructions, skillList(definition.skills), args.task];
			const started = await api.memo("started", api.now(), context);
			const call = await api.executeTool(
				SPAWN,
				{ name: `${args.agent}-${api.taskId}`, task: task.filter(Boolean).join("\n\n"), tools: definition.tools, wait: true },
				context,
				{ wait: false, key: "run" },
			);
			if (api.wake === undefined) return { kind: "wait" as const, on: [call.taskId], policy: "all" as const };
			const result = await call.result(context);
			const answer = result.structuredOutput;
			const conversation = result.details?.conversation;
			const spent = conversation && (await api.snapshot(UsageDoc, conversationId(conversation), context));
			return {
				...text(answer?.text ?? answer?.error ?? JSON.stringify(result.diagnostics)),
				details: { agent: args.agent, conversation, usage: [elapsed(api.now() - started), ...usageParts(totalOf(spent))].join(" · ") },
				...(result.isError || answer?.error !== undefined ? { isError: true } : {}),
			};
		},
	};
}

/** Roam's ledger for a conversation, as the CLI's usage line reads it. */
function totalOf(ledger: any) {
	const spent: any[] = ledger ? [...Object.values(ledger.models), ...Object.values(ledger.tools)] : [];
	const sum = (pick: (usage: any) => number) => spent.reduce((total, usage) => total + pick(usage), 0);
	return { input_tokens: sum((u) => u.input), output_tokens: sum((u) => u.output), cost_usd: sum((u) => u.cost.total) };
}

/** The step a conversation's earlier skill reads leave it on. */
async function position(conversation: { entries(...args: any[]): Promise<any> }, recipe: LoadedRecipe, context: any) {
	const messages: unknown[] = [];
	let cursor: unknown;
	do {
		const page = await conversation.entries({ order: "ascending" }, 200, cursor, context);
		for (const { model } of page.items) for (const message of model ?? []) messages.push({ type: "message", message });
		cursor = page.next;
	} while (cursor !== undefined);
	return positionOf(messages, recipe.steps);
}

function stepValue(at: ReturnType<typeof positionOf>, recipe: LoadedRecipe): Static<typeof StepValue> {
	const { phase, steps } = stepState(at, recipe.steps);
	return { ...(phase ? { phase } : {}), steps };
}

/** Moves the step on each whole read of a skill, by the CLI's own rules. */
function track(recipe: LoadedRecipe) {
	return hook(ToolTask, {
		afterTool: async (call, result, api, context) => {
			const read = SKILL_READ_TOOLS.has(call.name) && !result.isError && isMain(await api.agent(context));
			const skill = !read ? undefined : wholeSkillRead(call.arguments, recipe.steps);
			if (skill === undefined) return undefined;
			const at = advance(await position(api, recipe, context), skill, recipe.steps);
			await chord(async (ctx) => (await ctx.get(Step, {})).move(stepValue(at, recipe), ctx), context);
			return undefined;
		},
	});
}
