import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { ids, owner as machineOwner, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { loadRecipe } from "@introspection-ai/recipes/roam";
import { RecipeKind } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const PLUGINS = join(process.cwd(), "node_modules/@earendil-works/pi-roam/plugins");
const FOLDER = new URL("demo-recipe", import.meta.url).pathname;
let t: any, h: any, owner: any;
const addRecipe = (workspace: any) => t.host.root(async (ctx: any) =>
	(await makeThing(await ctx.get(Things, {}), RecipeKind, { workspace, name: "Brief", input: { folder: FOLDER }, by: { kind: "person", person: owner.person } }, ctx)).thing, context);
beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
	owner = await machineOwner(t, context);
	const thing = await addRecipe(h.workspace);
	await h.held(thing, () => true, context);
	await new Promise((r) => setTimeout(r, 1500));
});
afterEach(async () => { try { await h?.close(context); } finally { await t?.close(context); } });
const call = (name: string, args: any) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const done = fauxAssistantMessage([fauxText("Done.")]);

it("gives the Recipe's prompt, skills and wrapped tool", async () => {
	h.respond([call("word_count", { text: "one two three" }), done]);
	assert.equal((await h.ask("Count", context)).status, "done");
	assert.deepEqual([...h.sections().values()].join("\n").match(/Never invent a number|build-draft: Write the brief/g), ["Never invent a number", "build-draft: Write the brief"]);
	assert.equal(h.results()[0].text, "3 words");
});

it("reports a Recipe tool's error result as one", async () => {
	h.respond([call("word_count", { text: "" }), done]);
	assert.equal((await h.ask("Count", context)).status, "done");
	assert.equal(h.results()[0].isError, true);
});

it("shows the model only the Recipe's skills, not one Roam finds itself", async () => {
	const work = await mkdtemp(join(t.home, "work-"));
	await mkdir(join(work, ".agents/skills/stray"), { recursive: true });
	await writeFile(join(work, ".agents/skills/stray/SKILL.md"), "---\nname: stray\ndescription: A stray skill.\n---\n");
	const one: any = await t.host.get(OneThing, { kind: ThisDevice.name }, context);
	const machine: any = await until(one.thing, (thing) => thing !== "", context);
	const plugins = ["prompt", "environments", "mentions"].map((name) => join(PLUGINS, name));
	const session: any = await testHarness(t, { plugins: [ROOT, ...plugins], location: { machine, folder: ids.folder(work) } }, context);
	try {
		const skillsOf = async () => {
			session.respond([done]);
			assert.equal((await session.ask("Hello", context)).status, "done");
			return session.sections();
		};
		// Without the Recipe, Roam lists it: the check below means something.
		assert.match((await skillsOf()).get("skills"), /stray/);
		const thing = await addRecipe(session.workspace);
		await session.held(thing, () => true, context);
		await new Promise((r) => setTimeout(r, 1500));
		const sections = await skillsOf();
		assert.match(sections.get("recipe_skills"), /build-draft/);
		assert.equal(sections.get("skills"), undefined);
	} finally { await session.close(context); }
});

it("gives a Recipe the packages its host has, and says which others are missing", async () => {
	const folder = await mkdtemp(join(tmpdir(), "recipes-host-"));
	await cp(FOLDER, folder, { recursive: true });
	const tool = (name: string) => `export default (pi) => pi.registerTool({ name: "${name}", label: "", description: "", parameters: Type.Object({}), execute: async () => ({ content: [] }) });`;
	await writeFile(join(folder, "extensions/word-count.ts"), `import { Type } from "typebox";\nimport "@introspection-ai/recipes/roam";\n${tool("word_count")}`);
	assert.deepEqual((await loadRecipe(folder)).tools.map(({ name }) => name), ["word_count"]);
	const other = await mkdtemp(join(tmpdir(), "recipes-host-"));
	await cp(folder, other, { recursive: true });
	await writeFile(join(other, "extensions/word-count.ts"), `import { Type } from "not-installed";\n${tool("word_count")}`);
	const { tools, skipped } = await loadRecipe(other);
	assert.deepEqual(tools, []);
	assert.match(skipped.join("\n"), /not-installed/);
	await Promise.all([folder, other].map((it) => rm(it, { recursive: true })));
});
