import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner as machineOwner, TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { callAnswer, entries, FOLDER, Q, request, results, send, setFolder, setUp, step, transcript } from "./e2e.ts";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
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
it("keeps the question across a server restart, then takes a typed reply", async () => {
	let { t, owner, session } = await world([callAnswer("ask_user_question", Q as any), "Done."]);
	try {
		send(t, owner, session).catch(() => {});
		const before = await request(t, owner);
		t = await t.restart(context);
		assert.equal(await request(t, owner), before);
		await request(t, owner, { answers: { Scope: ["Small"] }, reply: "Ship it Friday" });
		assert.deepEqual(await results(t, owner, session), ["Scope: Small\nThe user responded: Ship it Friday"]);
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
	await writeFile(`${folder}/agents/agent.yaml`, (await readFile(`${folder}/agents/agent.yaml`, "utf8")).replace("show_artifact, ", ""));
	await writeFile(`${folder}/agents/reviewer.yaml`, (await readFile(`${folder}/agents/reviewer.yaml`, "utf8")).replace("[read,", "[read, show_artifact,"));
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
it("searches with grep, find and ls, also for a subagent without bash", async () => {
	const folder = join(await mkdtemp(join(tmpdir(), "recipe-")), "demo");
	await cp(FOLDER, folder, { recursive: true });
	await writeFile(`${folder}/agents/reviewer.yaml`, (await readFile(`${folder}/agents/reviewer.yaml`, "utf8")).replace("[read,", "[read, grep, find, ls,"));
	const { t, owner, session } = await world([
		callAnswer("agent", { agent: "reviewer", task: "Review the brief." }),
		callAnswer("grep", { pattern: "^name: (build|check)-(review|claims)$", path: "skills", glob: "*.md" }),
		callAnswer("grep", { pattern: "no such words here" }),
		callAnswer("grep", { pattern: "(" , path: "skills" }),
		callAnswer("find", { pattern: "agents/**/*.yaml" }),
		callAnswer("ls", { path: "skills" }),
		"Done.",
	], folder);
	try {
		await send(t, owner, session);
		const [run] = await entries(t, owner, session);
		const [, found, none, broken, files, names] = await results(t, owner, session, run.model[0].details.conversation);
		assert.equal(found, "build-review/SKILL.md:2:name: build-review\ncheck-claims/SKILL.md:2:name: check-claims");
		assert.equal(none, "No matches found");
		assert.match(broken!, /\(/);
		assert.equal(files, "agents/agent.yaml\nagents/reviewer.yaml");
		assert.match(names!, /^build-brainstorm\/\nbuild-draft\/\n/);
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
