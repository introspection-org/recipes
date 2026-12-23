import { it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { openPage, owner as machineOwner, TEST_MODEL_PROVIDER, SHOTS, BROWSER_SKIP } from "@earendil-works/pi-roam/v1/testing";
import { callAnswer, FOLDER, Q, request, results, send, setUp } from "./e2e.ts";
const ROOT = fileURLToPath(new URL("../plugin/", import.meta.url));
const SHOT = SHOTS;
it("shows phases and the question form, and continues on the answer", { skip: BROWSER_SKIP }, async () => {
	let server: any, owner: any, made: any;
	const page: any = await openPage({
		plugins: [ROOT, TEST_MODEL_PROVIDER],
		viewport: { width: 1280, height: 900, phone: false },
		as: async (s: any) => {
			server = s;
			owner = await machineOwner(s, context);
			made = await setUp(s, owner, [
				callAnswer("read", { path: `${FOLDER}/skills/build-brainstorm/SKILL.md` }),
				callAnswer("read", { path: `${FOLDER}/skills/build-draft/SKILL.md` }),
				callAnswer("ask_user_question", Q as any),
				callAnswer("word_count", { text: "a short brief for sales" }),
				"Done. The draft uses your chosen **gpt-6.1-sol, medium thinking**, with no tools. Reply **“Approve all”** or tell me.",
			]);
			return { ...owner, name: "Anna" };
		},
	} as any, context);
	try {
		await page.open(`/w/${made.path.join("/")}?app=pi.coding.app`);
		await page.browser.wait(`document.querySelector("[data-coding-session]") !== null`);
		send(server, owner, made.session).catch(() => {});
		await request(server, owner);
		await page.browser.wait(`document.querySelector("[data-option]") !== null`);
		await new Promise((r) => setTimeout(r, 1200));
		await page.browser.screenshot(`${SHOT}/asked.png`);
		assert.equal(await page.browser.evaluate(`document.querySelector("[data-recipe-step]")?.textContent`), "build ✓ brainstorm ▸ draft ○ review");
		assert.equal(await page.browser.evaluate(`[...document.querySelectorAll("[data-option]")].some((o) => /[*\`]/.test(o.textContent)) || /\\*\\*/.test(document.querySelector("[data-option]").closest("article, section, main").textContent)`), false);
		await page.browser.evaluate(`for (const l of ["Small","Sales","Legal"]) document.querySelector('[data-option="' + l + '"] [role]').click()`);
		await new Promise((r) => setTimeout(r, 400));
		await page.browser.screenshot(`${SHOT}/picked.png`);
		await page.browser.evaluate(`document.querySelector("[data-send-answers]").click()`);
		assert.deepEqual((await results(server, owner, made.session)).slice(2), ["Scope: Small\nReaders: Sales, Legal", "5 words"]);
		await new Promise((r) => setTimeout(r, 1000));
		await page.browser.screenshot(`${SHOT}/done.png`);
	} finally { await page.close(context); }
});
