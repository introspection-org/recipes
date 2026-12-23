import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { owner as machineOwner, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { RecipeKind } from "../plugin/contract.ts";

const ROOT = fileURLToPath(new URL("../plugin/", import.meta.url));
const FOLDER = new URL("../demo-recipe", import.meta.url).pathname;
let t: any, h: any, owner: any;
beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT] }, context);
	owner = await machineOwner(t, context);
	const thing = await t.host.root(async (ctx: any) =>
		(await makeThing(await ctx.get(Things, {}), RecipeKind, { workspace: h.workspace, name: "Brief", input: { folder: FOLDER }, by: { kind: "person", person: owner.person } }, ctx)).thing, context);
	await h.held(thing, () => true, context);
	await new Promise((r) => setTimeout(r, 1500));
});
afterEach(async () => { try { await h?.close(context); } finally { await t?.close(context); } });
const call = (name: string, args: any) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const done = fauxAssistantMessage([fauxText("Done.")]);

it("gives the Recipe's prompt, skills and wrapped tool", async () => {
	h.respond([call("word_count", { text: "one two three" }), done]);
	assert.equal((await h.ask("Count", context)).status, "done");
	assert.deepEqual([...h.sections().values()].join("\n").match(/Never invent a number|build-draft: The draft step/g), ["Never invent a number", "build-draft: The draft step"]);
	assert.equal(h.results()[0].text, "3 words");
});
