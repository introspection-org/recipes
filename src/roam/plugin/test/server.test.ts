import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, ThingsList, until } from "@earendil-works/pi-roam/v1";
import { owner as machineOwner, TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { as as asOwner, callAnswer, entries, fakeCli, FOLDER, openRequest, Q, request, results, send, setFolder, setUp, step, transcript } from "./e2e.ts";
import { matches } from "../search.ts";
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const world = async (script: string[], folder?: string) => {
	const t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	const owner = await machineOwner(t, context);
	return { t, owner, ...(await setUp(t, owner, script, ...(folder === undefined ? [] : [folder]))) };
};
it("answers two questions as the call's one result", async () => {
	const { t, owner, session } = await world([callAnswer("ask_user_question", Q as any), "Done."]);
	try {
		await send(t, owner, session);
		await request(t, owner, { answers: { Scope: ["Small"], Readers: ["Sales", "Legal"] } });
		assert.deepEqual(await results(t, owner, session), ["Scope: Small\nReaders: Sales, Legal"]);
	} finally { await t.close(context); }
});
it("keeps the answers of two questions with one header apart", async () => {
	const { t, owner, session } = await world([callAnswer("ask_user_question", { questions: Q.questions.map((q) => ({ ...q, header: "Scope" })) } as any), "Done."]);
	try {
		send(t, owner, session).catch(() => {});
		const { input } = await openRequest(t, owner);
		assert.deepEqual(input.questions.map(({ header }: any) => header), ["Scope", "Scope (2)"]);
		await request(t, owner, { answers: { Scope: ["Small"], "Scope (2)": ["Sales"] } });
		assert.deepEqual(await results(t, owner, session), ["Scope: Small\nScope (2): Sales"]);
	} finally { await t.close(context); }
});
it("keeps the question across a server restart, then takes a typed reply", async () => {
	let { t, owner, session } = await world([callAnswer("ask_user_question", Q as any), "Done."]);
	try {
		send(t, owner, session).catch(() => {});
		const before = await request(t, owner);
		t = await t.restart(context);
		assert.equal(await request(t, owner), before);
		await request(t, owner, { answers: { Scope: ["Small"], Readers: ["The board"] } });
		assert.deepEqual(await results(t, owner, session), ["Scope: Small\nReaders: The board"]);
	} finally { await t.close(context); }
});
it("runs a Recipe subagent as its own conversation", async () => {
	// The faux model gives every conversation the same script: the child's `agent` call is refused, then it answers.
	const { t, owner, session } = await world([callAnswer("agent", { agent: "reviewer", task: "Review the brief." }), "Done."]);
	try {
		await send(t, owner, session);
		assert.deepEqual(await results(t, owner, session), ["Done."]);
	} finally { await t.close(context); }
});
it("gives a subagent a tool only it lists, and keeps that tool from the main agent", async () => {
	const { t, owner, session } = await world([
		callAnswer("agent", { agent: "reviewer", task: "Review the brief." }),
		callAnswer("list_numbers", { text: "12 stores, 3 regions" }),
		"Done.",
	]);
	try {
		await send(t, owner, session);
		const [run] = await entries(t, owner, session);
		const [, refused] = await results(t, owner, session);
		assert.match(refused!, /only for this Recipe's subagents/);
		const child = await results(t, owner, session, run.model[0].details.conversation);
		assert.equal(child.at(-1), "12, 3");
		// It has its own instructions and skills, and not the main agent's.
		const seen = JSON.stringify(await transcript(t, owner, session, run.model[0].details.conversation));
		assert.match(seen, /strict reviewer/);
		assert.match(seen, /Write in plain English/);
		assert.match(seen, /check-claims: Match each number/);
		assert.doesNotMatch(seen, /one-page product briefs|build-draft/);
		assert.match(JSON.stringify(await transcript(t, owner, session)), /one-page product briefs/);
	} finally { await t.close(context); }
});
it("reports a subagent that fails as an error", async () => {
	// An answer the faux model can't read, so the subagent's request fails (and then the main agent's).
	const broken = callAnswer("read", {}).slice(0, -1);
	const { t, owner, session } = await world([callAnswer("agent", { agent: "reviewer", task: "Review the brief." }), broken]);
	try {
		await send(t, owner, session);
		const [run] = (await transcript(t, owner, session, undefined, "pi.tool-result")).filter((e: any) => e.kind === "pi.tool-result");
		assert.equal(run.model[0].isError, true);
	} finally { await t.close(context); }
});
it("gives a subagent show_artifact when only it lists it", async () => {
	const folder = join(await mkdtemp(join(tmpdir(), "recipe-")), "demo");
	await cp(FOLDER, folder, { recursive: true });
	await writeFile(`${folder}/agents/agent.yaml`, (await readFile(`${folder}/agents/agent.yaml`, "utf8")).replace("  - show_artifact\n", ""));
	await writeFile(`${folder}/agents/reviewer.yaml`, (await readFile(`${folder}/agents/reviewer.yaml`, "utf8")).replace("  - read\n", "  - read\n  - show_artifact\n"));
	const { t, owner, session } = await world([
		callAnswer("agent", { agent: "reviewer", task: "Review the brief." }),
		callAnswer("show_artifact", { path: "package.json" }),
		"Done.",
	], folder);
	try {
		await send(t, owner, session);
		const [run] = await entries(t, owner, session);
		assert.match((await results(t, owner, session))[1]!, /only for this Recipe's subagents/);
		assert.match((await results(t, owner, session, run.model[0].details.conversation)).at(-1)!, /Opened package.json/);
	} finally { await t.close(context); }
});
it("moves the phases line when a skill is read, not when it is shown", async () => {
	for (const [tool, moved] of [["show_artifact", false], ["read", true]] as const) {
		const { t, owner, session } = await world([callAnswer(tool, { path: `${FOLDER}/skills/build-outline/SKILL.md` }), "Done."]);
		try {
			await send(t, owner, session);
			const [result] = await entries(t, owner, session);
			assert.equal(result.model[0].isError, false);
			assert.equal(JSON.stringify(await step(t, owner, session)).includes("current"), moved, tool);
		} finally { await t.close(context); }
	}
});
it("shows the phases line again after a server restart", async () => {
	let { t, owner, session } = await world([callAnswer("read", { path: `${FOLDER}/skills/build-outline/SKILL.md` }), "Done."]);
	try {
		await send(t, owner, session);
		await entries(t, owner, session);
		const before = await step(t, owner, session);
		assert.match(JSON.stringify(before), /current/);
		t = await t.restart(context);
		let after = await step(t, owner, session);
		for (let i = 0; i < 100 && after === null; i++) {
			await new Promise((r) => setTimeout(r, 100));
			after = await step(t, owner, session);
		}
		assert.deepEqual(after, before);
	} finally { await t.close(context); }
});
it("starts the phases line over for another Recipe, and shows it again on return", async () => {
	const other = await mkdtemp(join(tmpdir(), "recipe-"));
	await cp(FOLDER, other, { recursive: true });
	for (const skill of ["build-outline", "build-draft"]) await rename(join(other, "skills", skill), join(other, "skills", skill.replace("build", "plan")));
	for (const file of ["agents/agent.yaml", "skills/plan-outline/SKILL.md", "skills/plan-draft/SKILL.md"]) {
		await writeFile(join(other, file), (await readFile(join(other, file), "utf8")).replace(/\bbuild\b/g, "plan"));
	}
	await writeFile(join(other, "agents/agent.yaml"), `brand: Acme Briefs\n${await readFile(join(other, "agents/agent.yaml"), "utf8")}`);
	const { t, owner, session, recipe } = await world([callAnswer("read", { path: `${FOLDER}/skills/build-outline/SKILL.md` }), "Done."]);
	const becomes = async (wanted: unknown) => {
		let now = await step(t, owner, session);
		for (let i = 0; i < 100 && JSON.stringify(now) !== JSON.stringify(wanted); i++) {
			await new Promise((r) => setTimeout(r, 100));
			now = await step(t, owner, session);
		}
		assert.deepEqual(now, wanted);
	};
	try {
		await send(t, owner, session);
		await entries(t, owner, session);
		const before = await step(t, owner, session);
		assert.match(JSON.stringify(before), /⧈ Introspection.*current/);
		await setFolder(t, owner, recipe, other);
		await becomes({ brand: "Acme Briefs", steps: [] });
		await setFolder(t, owner, recipe, FOLDER);
		await becomes(before);
	} finally { await t.close(context); }
});
it("matches file names as Pi's globs do, dotfiles included", () => {
	const files = [".env", "env", "a.ts", ".github/ci.yml", "src/.env", "src/b.ts"];
	const found = (glob: string) => files.filter((file) => matches(file, glob));
	assert.deepEqual(found(".env"), [".env", "src/.env"]);
	assert.deepEqual(found("env"), ["env"]);
	assert.deepEqual(found(".*"), [".env", "src/.env"]);
	assert.deepEqual(found("{.env,a.ts}"), [".env", "a.ts", "src/.env"]);
	assert.deepEqual(found("*"), files);
	assert.deepEqual(found("[.]env"), [".env", "src/.env"]);
	assert.deepEqual(found("[!.]*"), ["env", "a.ts", ".github/ci.yml", "src/b.ts"]);
	assert.deepEqual(found("a[.]ts"), ["a.ts"]);
	assert.deepEqual(found("**/*.yml"), [".github/ci.yml"]);
	assert.deepEqual(found("./src/**/*.ts"), ["src/b.ts"]);
});
it("searches with grep, find and ls, also for a subagent without bash", async () => {
	const folder = join(await mkdtemp(join(tmpdir(), "recipe-")), "demo");
	await cp(FOLDER, folder, { recursive: true });
	await writeFile(`${folder}/agents/reviewer.yaml`, (await readFile(`${folder}/agents/reviewer.yaml`, "utf8")).replace("  - read\n", "  - read\n  - grep\n  - find\n  - ls\n"));
	await writeFile(`${folder}/many.txt`, "a match\n".repeat(200_000));
	const { t, owner, session } = await world([
		callAnswer("agent", { agent: "reviewer", task: "Review the brief." }),
		callAnswer("grep", { pattern: "^name: (build|check)-(draft|claims)$", path: "skills", glob: "*.md" }),
		callAnswer("grep", { pattern: "no such words here" }),
		callAnswer("grep", { pattern: "(" , path: "skills" }),
		callAnswer("grep", { pattern: "a match", path: `${folder}/many.txt`, limit: 1 }),
		callAnswer("find", { pattern: "agents/**/*.yaml" }),
		callAnswer("ls", { path: "skills" }),
		"Done.",
	], folder);
	try {
		await send(t, owner, session);
		const [run] = await entries(t, owner, session);
		const [, found, none, broken, many, files, names] = await results(t, owner, session, run.model[0].details.conversation);
		assert.equal(found, "build-draft/SKILL.md:2:name: build-draft\ncheck-claims/SKILL.md:2:name: check-claims");
		assert.equal(none, "No matches found");
		assert.match(broken!, /\(/);
		assert.equal(many!.match(/a match/g)?.length, 1);
		assert.equal(files, "agents/agent.yaml\nagents/reviewer.yaml");
		assert.match(names!, /^build-draft\/\nbuild-outline\/\n/);
		assert.match((await results(t, owner, session))[1]!, /only for this Recipe's subagents/);
	} finally { await t.close(context); }
});
it("runs the Recipe's tool after its folder is corrected in the settings", async () => {
	const { t, owner, session, recipe } = await world([callAnswer("word_count", { text: "three word brief" }), "Done."], "/no/such/recipe");
	try {
		await setFolder(t, owner, recipe, FOLDER);
		await send(t, owner, session);
		assert.deepEqual(await results(t, owner, session), ["3 words"]);
	} finally { await t.close(context); }
});
/** An MCP server over HTTP with the tools `echo` and `add`. */
async function mcpServer() {
	const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: { message: { type: "string" } } } });
	const server = createServer(async (incoming, response) => {
		if (incoming.method !== "POST") return void response.writeHead(405).end();
		let body = "";
		for await (const chunk of incoming) body += chunk;
		const { id, method, params } = JSON.parse(body);
		if (id === undefined) return void response.writeHead(202).end();
		const result =
			method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
			: method === "tools/list" ? { tools: [tool("echo"), tool("add")] }
			: method === "tools/call" ? { content: [{ type: "text", text: `${params.name}: ${params.arguments.message}` }] }
			: {};
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as any).port}/mcp`, close: () => (server.closeAllConnections(), server.close()) };
}
const mcpServersIn = (t: any, who: any, workspace: any, count: number) =>
	asOwner(t, who, async (ctx: any) => {
		const list: any = await ctx.get(ThingsList, { workspace, kind: McpServerKind.name, from: "" });
		return ((await until(list.list, (it: any) => it.rows.length === count, ctx)) as any).rows.map((row: any) => row.name);
	});
it("connects the Recipe's MCP servers, and gives each agent only the tools it lists", async () => {
	const server = await mcpServer();
	const folder = await mkdtemp(join(tmpdir(), "recipe-"));
	await cp(FOLDER, folder, { recursive: true });
	const pack = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
	pack.pi.mcp = { servers: [{ id: "my-contacts", tools: { include: ["*"] } }] };
	await writeFile(join(folder, "package.json"), JSON.stringify(pack));
	await mkdir(join(folder, ".pi"));
	await writeFile(join(folder, ".pi/mcp.local.json"), JSON.stringify({ servers: [{ id: "my-contacts", transport: "streamable_http", url: server.url }] }));
	// Its name starts with the other subagent's, whose tools it must not get.
	const strict = (await readFile(join(folder, "agents/reviewer.yaml"), "utf8")).replace("name: reviewer", "name: reviewer-strict");
	await writeFile(join(folder, "agents/reviewer-strict.yaml"), strict);
	const main = join(folder, "agents/agent.yaml");
	await writeFile(main, (await readFile(main, "utf8")).replace("  - reviewer\n", "  - reviewer\n  - reviewer-strict\n"));
	for (const [name, tool] of [["agent", "echo"], ["reviewer", "add"], ["reviewer-strict", "echo"]]) {
		const path = join(folder, `agents/${name}.yaml`);
		await writeFile(path, `${await readFile(path, "utf8")}\nmcp: { mode: codemode, servers: { my-contacts: { include: [${tool}] } } }\n`);
	}
	const attempt = (tool: string) => `await tools.mcp__my_contacts__${tool}({ message: "hi" }).then((it) => it.content?.[0].text ?? it, (error) => String(error))`;
	const both = callAnswer("codemode", { code: `return [${attempt("echo")}, ${attempt("add")}];` });
	const { t, owner, session, path, recipe } = await world([both, callAnswer("agent", { agent: "reviewer", task: "Go." }), callAnswer("agent", { agent: "reviewer-strict", task: "Go." }), "Done."], folder);
	try {
		await send(t, owner, session);
		const [main] = await results(t, owner, session);
		assert.match(main!, /echo: hi/);
		assert.match(main!, /does not give the agent agent the tool mcp__my_contacts__add/);
		const all = await entries(t, owner, session);
		for (const [agent, given, refused] of [["reviewer", "add", "echo"], ["reviewer-strict", "echo", "add"]] as const) {
			const run = all.find((e: any) => e.model?.[0]?.details?.agent === agent);
			const child = (await results(t, owner, session, run.model[0].details.conversation)).join("\n");
			assert.match(child, new RegExp(`${given}: hi`));
			assert.match(child, new RegExp(`does not give the agent ${agent} the tool mcp__my_contacts__${refused}`));
		}
		assert.deepEqual(await mcpServersIn(t, owner, path[1], 1), ["my-contacts"], "beside the Recipe, not in the session");
		await setFolder(t, owner, recipe, FOLDER);
		await mcpServersIn(t, owner, path[1], 0);
		await setFolder(t, owner, recipe, folder);
		await mcpServersIn(t, owner, path[1], 1);
		await t.host.root(async (ctx: any) => (await ctx.get(Things, {})).remove({ thing: recipe.thing }, ctx), context);
		await mcpServersIn(t, owner, path[1], 0);
	} finally { await t.close(context); server.close(); }
});
it("refuses a tool of an MCP server the agent does not list, however Roam shortens its name", async () => {
	const server = await mcpServer();
	const folder = await mkdtemp(join(tmpdir(), "recipe-"));
	await cp(FOLDER, folder, { recursive: true });
	const ids = ["contacts", "contacts__private", "private-address-book-of-the-whole-company"];
	const pack = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
	pack.pi.mcp = { servers: ids.map((id) => ({ id, tools: { include: ["*"] } })) };
	await writeFile(join(folder, "package.json"), JSON.stringify(pack));
	await mkdir(join(folder, ".pi"));
	await writeFile(join(folder, ".pi/mcp.local.json"), JSON.stringify({ servers: ids.map((id) => ({ id, transport: "streamable_http", url: server.url })) }));
	const agent = join(folder, "agents/agent.yaml");
	const reviewer = join(folder, "agents/reviewer.yaml");
	await writeFile(agent, `${await readFile(agent, "utf8")}\nmcp: { mode: codemode, servers: { contacts: { include: ["*"] } } }\n`);
	await writeFile(reviewer, `${await readFile(reviewer, "utf8")}\nmcp: { mode: codemode, servers: { contacts__private: { include: ["*"] }, private-address-book-of-the-whole-company: { include: ["*"] } } }\n`);
	const attempt = (name: string) => `await tools.mcp__${name}__echo({ message: "hi" }).then((it) => it.content?.[0].text ?? it, (error) => String(error))`;
	const { t, owner, session } = await world([callAnswer("codemode", { code: `return [${["contacts", "contacts_private", "private_address_book_of_the_wh"].map(attempt)}];` }), "Done."], folder);
	try {
		await send(t, owner, session);
		const [said] = await results(t, owner, session);
		assert.match(said!, /echo: hi/);
		assert.match(said!, /does not give the agent agent the tool mcp__contacts_private__echo/);
		assert.match(said!, /does not give the agent agent the tool mcp__private_address_book_of_the_wh__echo/);
	} finally { await t.close(context); server.close(); }
});
it("opens an Introspection page: a link to carry on with, or a wait the page or the person ends", async () => {
	const cli = await fakeCli();
	const github = { target: { kind: "integration", provider: "github" }, reason: "So I can open pull requests.", wait: true };
	const { t, owner, session } = await world([
		callAnswer("introspection_open", { target: { kind: "task", task: "t-1" }, reason: "The run." }),
		callAnswer("introspection_open", github),
		callAnswer("introspection_open", { ...github, target: { kind: "sso", provider: "google" } }),
		callAnswer("introspection_open", { ...github, target: { kind: "integration", provider: "broken" } }),
		callAnswer("introspection_open", { ...github, target: { kind: "runtime", runtime: "travel-agent" } }),
		callAnswer("introspection_open", { ...github, target: { kind: "runtime", runtime: "travel-agent" } }),
		"Done.",
	]);
	try {
		send(t, owner, session).catch(() => {});
		const first = await openRequest(t, owner);
		await fetch(first.input.url);
		const second = await openRequest(t, owner, first.request);
		assert.equal(second.input.url, undefined, "the CLI has no page for this one");
		await request(t, owner, {});
		let page = await openRequest(t, owner, second.request);
		// The run that fails shows its link too, until it ends.
		if (page.input.url.includes("state=once")) page = await openRequest(t, owner, page.request);
		await fetch(page.input.url);
		const left = await openRequest(t, owner, page.request);
		await request(t, owner, {});
		const [link, back, done, failed, returned, said] = await results(t, owner, session);
		assert.deepEqual([returned, said], ["Answer: returned", "Answer: returned"]);
		await assert.rejects(fetch(left.input.url), "answering here stops the CLI, not only its launcher");
		assert.match(link!, /link/);
		assert.equal((await entries(t, owner, session))[0].model[0].details.url, "http://127.0.0.1:1/open?--task=t-1");
		assert.equal(back, "Answer: connected");
		assert.equal(done, "Answer: connected");
		assert.match(failed!, /not logged in/);
		assert.doesNotMatch(failed!, /state=once|Opening/);
	} finally { await t.close(context); await cli.remove(); }
});
