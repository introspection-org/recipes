import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner as machineOwner, TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { callAnswer, FOLDER, Q, request, results, send, setFolder, setUp } from "./e2e.ts";
const ROOT = fileURLToPath(new URL("../plugin/", import.meta.url));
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
it("runs the Recipe's tool after its folder is corrected in the settings", async () => {
	const { t, owner, session, recipe } = await world([callAnswer("word_count", { text: "three word brief" }), "Done."], "/no/such/recipe");
	try {
		await setFolder(t, owner, recipe, FOLDER);
		await send(t, owner, session);
		assert.deepEqual(await results(t, owner, session), ["3 words"]);
	} finally { await t.close(context); }
});
