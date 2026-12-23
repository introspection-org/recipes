import { it } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { openPage, owner as machineOwner, TEST_MODEL_PROVIDER, SHOTS, BROWSER_SKIP } from "@earendil-works/pi-roam/v1/testing";
import { callAnswer, fakeCli, FOLDER, Q, request, results, send, setUp } from "./e2e.ts";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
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
				callAnswer("read", { path: `${FOLDER}/skills/build-outline/SKILL.md` }),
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
		assert.equal(await page.browser.evaluate(`document.querySelector("[data-recipe-step]")?.textContent`), "build ✓ outline ▸ draft");
		// One line, right of the model, with the current step in sight however little room there is.
		const line = (width: string) => page.browser.evaluate(`(async () => {
			const line = document.querySelector("[data-recipe-step]"); const root = line.parentElement;
			root.style.maxWidth = "${width}"; await new Promise((r) => setTimeout(r, 200));
			const [at, step] = [line.getBoundingClientRect(), line.querySelector("[data-current]").getBoundingClientRect()];
			const footer = line.closest("[data-composer-footer]").getBoundingClientRect();
			const model = [...line.closest("[data-composer-footer]").querySelectorAll("button")].find((b) => /faux-1/.test(b.textContent)).getBoundingClientRect();
			return { height: at.height, oneLine: at.height < 30, right: at.left >= model.right - 1, seen: step.left >= at.left + 24 && step.left + 12 <= at.right, footer: Math.round(footer.height) };
		})()`);
		const [wide, narrow] = [await line("none"), await line("90px")];
		console.log("PHASES", JSON.stringify([wide, narrow]));
		assert.deepEqual({ ...narrow, footer: 0, height: 0 }, { height: 0, oneLine: true, right: true, seen: true, footer: 0 });
		assert.equal(narrow.footer, wide.footer);
		assert.ok(wide.footer < 45, `the footer grew to ${wide.footer}px`);
		await page.browser.screenshot(`${SHOT}/phases-narrow.png`);
		await line("none");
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

const REPORT = "# Launch brief\n\n**Goal:** ship the *small* release.\n\n| Team | Needs |\n| --- | --- |\n| Sales | one page |\n| Legal | an appendix |\n\n```ts\nconst ready = true;\n```\n";
it("previews a file in Roam's File pane, then reviews files in tabs", { skip: BROWSER_SKIP }, async () => {
	const out = `${FOLDER}/.test-out`;
	mkdirSync(out, { recursive: true });
	writeFileSync(`${out}/brief.md`, REPORT);
	writeFileSync(`${out}/C1-vague.md`, "---\ncheck: judge\napproved_by:\n---\n# C1\n\nThe reader is **vague**.\n");
	let server: any, owner: any, made: any;
	const page: any = await openPage({
		plugins: [ROOT, TEST_MODEL_PROVIDER],
		viewport: { width: 1440, height: 1000, phone: false },
		as: async (s: any) => {
			server = s;
			owner = await machineOwner(s, context);
			made = await setUp(s, owner, [
				callAnswer("show_artifact", { path: ".test-out/brief.md" }),
				callAnswer("show_artifact", { path: "../e2e.ts" }),
				callAnswer("review_artifacts", { title: "The **launch** files", items: [{ path: ".test-out/brief.md", label: "The brief" }, { path: ".test-out/C1-vague.md", label: "C1: a vague reader" }] }),
				"Done.",
			]);
			return { ...owner, name: "Anna" };
		},
	} as any, context);
	const js = (code: string) => page.browser.evaluate(code);
	const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
	try {
		await page.open(`/w/${made.path.join("/")}?app=pi.coding.app`);
		await page.browser.wait(`document.querySelector("[data-coding-session]") !== null`);
		// Roam opens a file only for a call that ends while the transcript shows.
		await page.browser.wait(`document.body.textContent.includes("Start of conversation")`);
		await pause(1000);
		send(server, owner, made.session).catch(() => {});
		await page.browser.wait(`document.querySelector("[data-review-tab]") !== null`);
		await page.browser.wait(`document.querySelector("[data-files-markdown] table") !== null`);
		await pause(800);
		await page.browser.screenshot(`${SHOT}/artifact.png`);
		assert.equal(await js(`document.querySelector("[data-files-markdown] strong").textContent`), "Goal:");
		assert.equal(await js(`document.querySelector("[data-review-file] strong").textContent`), "Goal:");
		await js(`document.querySelector('[data-decision="approved"] [role]').click()`);
		await js(`document.querySelector('[data-review-tab="1"]').click()`);
		await pause(300);
		await js(`document.querySelector('[data-decision="changes_requested"] [role]').click()`);
		await pause(200);
		await js(`document.querySelector("[data-submit-review]").click()`);
		await pause(400);
		assert.match(await js(`document.querySelector("[data-submit-review]").closest("form").textContent`), /Say what should change/);
		await page.browser.screenshot(`${SHOT}/review.png`);
		await js(`(() => { const box = document.querySelector("[data-review-comment]"); const area = box.matches("textarea") ? box : box.querySelector("textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, "Name the reader"); area.dispatchEvent(new Event("input", { bubbles: true })); })()`);
		await pause(300);
		await js(`document.querySelector("[data-submit-review]").click()`);
		const [shown, outside, reviewed] = await results(server, owner, made.session);
		assert.match(shown, /^Opened \.test-out\/brief\.md beside/);
		assert.match(outside, /outside the working directory/);
		assert.equal(reviewed, "Reviewed 2 files: 1 approved, 1 with changes requested, 0 not reviewed.\n.test-out/brief.md: approved\n.test-out/C1-vague.md: changes requested — \"Name the reader\"");
	} finally {
		await page.close(context);
		rmSync(out, { recursive: true, force: true });
	}
});
it("shows a Recipe subagent's run, and lists it", { skip: BROWSER_SKIP }, async () => {
	let server: any, owner: any, made: any;
	const page: any = await openPage({
		plugins: [ROOT, TEST_MODEL_PROVIDER],
		viewport: { width: 1280, height: 900, phone: false },
		as: async (s: any) => {
			server = s;
			owner = await machineOwner(s, context);
			made = await setUp(s, owner, [callAnswer("agent", { agent: "reviewer", task: "Review the brief." }), callAnswer("agent", { agent: "reviewer", task: "Review the appendix." }), "Done."]);
			return { ...owner, name: "Anna" };
		},
	} as any, context);
	try {
		await page.open(`/w/${made.path.join("/")}?app=pi.coding.app`);
		await page.browser.wait(`document.querySelector("[data-coding-session]") !== null`);
		await send(server, owner, made.session);
		await results(server, owner, made.session);
		await new Promise((r) => setTimeout(r, 1000));
		assert.match(await page.browser.evaluate(`document.querySelector("[data-agent-usage]").textContent`), /^\d\d:\d\d · .*↓\S+ · \$/);
		await page.browser.evaluate(`document.querySelector("[data-subagents-bar] button").click()`);
		await page.browser.wait(`document.querySelectorAll("[data-subagents-list]").length === 1`);
		await new Promise((r) => setTimeout(r, 800));
		await page.browser.screenshot(`${SHOT}/subagents-list.png`);
		assert.equal((await page.browser.evaluate(`document.querySelector("[data-subagents-list]").textContent`)).match(/reviewer-\d+/g)?.length, 2);
		await page.browser.evaluate(`document.querySelector("[data-open-agent]").click()`);
		await page.browser.wait(`/strict reviewer/.test(document.body.textContent)`);
		await new Promise((r) => setTimeout(r, 800));
		await page.browser.screenshot(`${SHOT}/subagent.png`);
	} finally { await page.close(context); }
});
it("asks the person to open an Introspection page, and goes on when they come back", { skip: BROWSER_SKIP }, async () => {
	const cli = await fakeCli();
	let server: any, owner: any, made: any;
	const page: any = await openPage({
		plugins: [ROOT, TEST_MODEL_PROVIDER],
		viewport: { width: 1280, height: 900, phone: false },
		as: async (s: any) => {
			server = s;
			owner = await machineOwner(s, context);
			made = await setUp(s, owner, [
				callAnswer("introspection_open", { target: { kind: "task", task: "t-1" }, reason: "The run I started." }),
				callAnswer("introspection_open", { target: { kind: "integration", provider: "github" }, reason: "So I can open pull requests on your repository.", wait: true }),
				"Done.",
			]);
			return { ...owner, name: "Anna" };
		},
	} as any, context);
	const js = (code: string) => page.browser.evaluate(code);
	try {
		await page.open(`/w/${made.path.join("/")}?app=pi.coding.app`);
		await page.browser.wait(`document.querySelector("[data-coding-session]") !== null`);
		send(server, owner, made.session).catch(() => {});
		await page.browser.wait(`document.querySelector("[data-open-form] a") !== null`);
		await new Promise((r) => setTimeout(r, 1000));
		await page.browser.screenshot(`${SHOT}/introspection-open.png`);
		assert.match(await js(`document.querySelector("[data-open-form]").textContent`), /Return to agent.*Install GitHub/);
		await fetch(await js(`document.querySelector("[data-open-form] a").href`));
		assert.equal((await results(server, owner, made.session)).at(-1), "Answer: connected");
		await page.browser.wait(`document.querySelector("[data-open-form]") === null`);
		await new Promise((r) => setTimeout(r, 800));
		await page.browser.screenshot(`${SHOT}/introspection-opened.png`);
	} finally { await page.close(context); await cli.remove(); }
});
