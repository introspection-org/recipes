// Shared: a session in a project whose Recipe thing points at the demo Recipe, on a real server and worker.
import { ids, testModelProvider, callAnswer } from "@earendil-works/pi-roam/v1/testing";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { idOf, Request, RequestInbox, sessionOf, ThingsList, until, uuidv7, withTicks, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { RecipeKind, RecipeStep } from "../contract.ts";
export const FOLDER = new URL("demo-recipe", import.meta.url).pathname;
export const Q = { questions: [
	{ question: "How long should the **brief** be? See `docs/brief.md`:\n\n- one page suits a *first read*\n- an appendix suits [legal](https://example.com)", header: "Scope", options: [{ label: "Small", description: "**One page**, saved as `brief.md`" }, { label: "Large", description: "with an appendix" }] },
	{ question: "Who will read it?", header: "Readers", multiSelect: true, options: [{ label: "Sales" }, { label: "Support" }, { label: "Legal" }] },
] };
export { callAnswer };
export async function setUp(server: any, owner: any, script: string[], folder: string | undefined = FOLDER) {
	return server.host.root(async (ctx: any) => {
		const things = await ctx.get(Things, {});
		const by = { kind: "person", person: owner.person } as const;
		const pi = await things.pi({}, ctx);
		const { workspace: project } = await makeWorkspace(things, Project, { workspace: pi, name: "Briefs", input: { folder: ids.folder(FOLDER) }, by }, ctx);
		const recipe = await makeThing(things, RecipeKind, { workspace: project, name: "Brief writer", input: folder === undefined ? {} : { folder }, by }, ctx);
		const provider = await testModelProvider(server, { workspace: project, by: owner, script }, ctx);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
		const made = await makeWorkspace(things, SessionWorkspace, { workspace: project, name: "Product brief", input: { model }, by }, ctx);
		return { path: [pi, project, made.workspace], session: sessionOf(made.workspace), recipe: { workspace: project, thing: recipe.thing } };
	}, context);
}
export const as = async (server: any, who: any, fn: any) => (await server.client(who, context)).root(fn, context);
async function mainOf(session: any, ctx: any) {
	const list = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
	const [row] = (await until(list.list, (l: any) => l.rows.length > 0, ctx) as any).rows;
	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row) } as any) as any;
	const main = await until(agent.main, (key: any) => key !== null, ctx);
	return ctx.get(AgentConversation, { session, conversation: main });
}
export const setFolder = (server: any, owner: any, recipe: any, folder: string) => as(server, owner, async (ctx: any) =>
	(withTicks(await ctx.get(RecipeKind.contract, recipe), "edit") as any).setFolder({ folder }, ctx));
export const send = (server: any, owner: any, session: any, text = "Write the brief.") => as(server, owner, async (ctx: any) =>
	(withTicks(await mainOf(session, ctx), "send") as any).submit({ parts: [text], whenBusy: "steer", requestId: uuidv7() }, ctx));
/** Every entry of the session's main conversation, or of `conversation`, once it has answered `Done.`, or holds an entry of kind `once`. */
export const transcript = (server: any, owner: any, session: any, conversation?: any, once?: string) => as(server, owner, async (ctx: any) => {
	const at = conversation === undefined ? await mainOf(session, ctx) : await ctx.get(AgentConversation, { session, conversation });
	const read = withTicks(at, "read") as any;
	const view: any = await until(read.view, (v: any) => v?.entries.some((e: any) => once !== undefined ? e.kind === once : e.kind === "pi.assistant" && JSON.stringify(e.model).includes("Done.")), ctx);
	return view.entries as any[];
});
export const entries = async (server: any, owner: any, session: any, conversation?: any) =>
	(await transcript(server, owner, session, conversation)).filter((e: any) => e.kind === "pi.tool-result");
/** What the phases line shows now. */
export const step = (server: any, owner: any, session: any) => as(server, owner, async (ctx: any) =>
	(await ctx.get(RecipeStep, { session })).step.value);
export const results = async (server: any, owner: any, session: any, conversation?: any) =>
	(await entries(server, owner, session, conversation)).map((e: any) => e.model[0].content.map((p: any) => p.text).join(""));
export const request = (server: any, owner: any, value?: any) => as(server, owner, async (ctx: any) => {
	const inbox = await ctx.get(RequestInbox, {});
	for (let i = 0; i < 300; i++) {
		const [row] = (await inbox.actionablePage({ limit: 10 }, ctx)).rows;
		if (row) return value === undefined ? row.request : (await ctx.get(Request, { request: row.request })).answer({ answer: value }, ctx);
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("no request");
});
