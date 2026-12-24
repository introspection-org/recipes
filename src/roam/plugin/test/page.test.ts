import { it } from "node:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { openPage, owner as machineOwner, TEST_MODEL_PROVIDER, SHOTS, BROWSER_SKIP } from "@earendil-works/pi-roam/v1/testing";
import { callAnswer, fakeCli, FOLDER, openRequest, Q, request, results, send, setFolder, setUp } from "./e2e.ts";

/** Leaves the conversation for its folder and comes back, which must keep a form as it was. */
async function awayAndBack(browser: any) {
	const form = `document.querySelector("[data-question-tab], [data-review-tab]")`;
	await browser.evaluate(`[...document.querySelectorAll("a")].find((a) => a.textContent.trim() === "Briefs").click()`);
	await browser.wait(`${form} === null`);
	await browser.back();
	await browser.wait(`${form} !== null`);
}
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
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
		assert.equal(await page.browser.evaluate(`document.querySelector("[data-recipe-step]")?.textContent`), "Introspection build ✓ outline ▸ draft");
		assert.ok(await page.browser.evaluate(`document.querySelector("[data-recipe-step] [data-introspection-mark]") !== null`));
		// One line above the message box, with the current step in sight however little room there is.
		const line = (width: string) => page.browser.evaluate(`(async () => {
			const line = document.querySelector("[data-recipe-step]"); const root = line.parentElement;
			root.style.maxWidth = "${width}"; await new Promise((r) => setTimeout(r, 200));
			const [at, step] = [line.getBoundingClientRect(), line.querySelector("[data-current]").getBoundingClientRect()];
			const box = document.querySelector("[data-composer-field]").getBoundingClientRect();
			return { oneLine: at.height < 30, above: at.bottom <= box.top, seen: step.left >= at.left + (line.scrollLeft > 0 ? 24 : 0) && step.left + 12 <= at.right };
		})()`);
		for (const width of ["none", "90px"]) assert.deepEqual(await line(width), { oneLine: true, above: true, seen: true }, width);
		await page.browser.screenshot(`${SHOT}/phases-narrow.png`);
		await line("none");
		assert.equal(await page.browser.evaluate(`[...document.querySelectorAll("[data-option]")].some((o) => /[*\`]/.test(o.textContent)) || /\\*\\*/.test(document.querySelector("[data-option]").closest("article, section, main").textContent)`), false);
		await page.browser.evaluate(`document.querySelector('[data-option="Small"] [role]').click()`);
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(await page.browser.evaluate(`document.querySelector("[data-question-tab][aria-selected=true]").textContent`), "Readers");
		await page.browser.type("[data-typed-answer]", "The board");
		await awayAndBack(page.browser);
		assert.equal(await page.browser.evaluate(`document.querySelector("[data-typed-answer]").value`), "The board");
		await page.browser.evaluate(`for (const l of ["Sales","Legal"]) document.querySelector('[data-option="' + l + '"] [role]').click()`);
		await new Promise((r) => setTimeout(r, 400));
		await page.browser.screenshot(`${SHOT}/picked.png`);
		// Nor does another question arriving, which makes Roam draw this form again, lose it.
		const first = await request(server, owner);
		const other = await setUp(server, owner, [callAnswer("ask_user_question", Q as any)]);
		send(server, owner, other.session).catch(() => {});
		await openRequest(server, owner, first);
		await new Promise((r) => setTimeout(r, 1000));
		await page.browser.evaluate(`document.querySelector("[data-question-tab='1']").click()`);
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(await page.browser.evaluate(`document.querySelector("[data-typed-answer]").value`), "The board");
		await page.browser.evaluate(`document.querySelector("[data-send-answers]").click()`);
		assert.deepEqual((await results(server, owner, made.session)).slice(2), ["Scope: Small\nReaders: Sales, Legal, The board", "5 words"]);
		await new Promise((r) => setTimeout(r, 1000));
		await page.browser.wait(`document.querySelector("[data-answered]") !== null`);
		assert.equal(await page.browser.evaluate(`document.querySelector("[data-answered]").textContent`).then((said: string) => said.replace(/^.*legal/s, "")), "SmallWho will read it?Sales, Legal, The board");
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
		const press = async (selector: string) => { await js(`document.querySelector('${selector}').click()`); await pause(300); };
		const shows = () => js(`document.querySelector("[data-review-tab][aria-selected=true]").dataset.reviewTab`);
		await press('[data-decision="approved"]');
		assert.equal(await shows(), "1");
		await press('[data-decision="changes_requested"]');
		await press("[data-save-decision]");
		assert.match(await js(`document.querySelector("[data-save-decision]").closest("form").textContent`), /Say what should change/);
		await page.browser.screenshot(`${SHOT}/review.png`);
		await js(`(() => { const box = document.querySelector("[data-review-comment]"); const area = box.matches("textarea") ? box : box.querySelector("textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(area, "Name the reader"); area.dispatchEvent(new Event("input", { bubbles: true })); })()`);
		await pause(300);
		await press('[data-review-tab="0"]');
		await press('[data-review-tab="summary"]');
		assert.equal(await js(`document.querySelector("[data-review-summary]").textContent`), "The briefApprovedC1: a vague readerChanges requestedName the reader", "what isn't saved yet counts too");
		assert.equal(await js(`document.querySelector("[data-approve-rest]")`), null);
		await press('[data-review-tab="1"]');
		await press("[data-save-decision]");
		assert.equal(await shows(), "summary");
		await awayAndBack(page.browser);
		assert.equal(await shows(), "summary");
		assert.equal(await js(`document.querySelector("[data-review-summary]").textContent`), "The briefApprovedC1: a vague readerChanges requestedName the reader");
		assert.equal(await js(`document.querySelector("[data-approve-rest]")`), null);
		await page.browser.screenshot(`${SHOT}/review-summary.png`);
		assert.match(await js(`document.body.textContent`), /The launch files/);
		await press("[data-submit-review]");
		const [shown, outside, reviewed] = await results(server, owner, made.session);
		await page.browser.wait(`document.querySelector("[data-answered]") !== null`);
		assert.equal(await js(`document.querySelector("[data-answered]").textContent`), "The briefApprovedC1: a vague readerChanges requested: Name the reader");
		await page.browser.screenshot(`${SHOT}/reviewed.png`);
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

it("offers the Recipe's prompts for a new conversation, and puts the one picked in the message box", { skip: BROWSER_SKIP }, async () => {
	let made: any;
	const page: any = await openPage({
		plugins: [ROOT, TEST_MODEL_PROVIDER],
		viewport: { width: 1280, height: 900, phone: false },
		as: async (s: any) => {
			const owner = await machineOwner(s, context);
			made = await setUp(s, owner, ["Done."]);
			return { ...owner, name: "Anna" };
		},
	} as any, context);
	const prompts = `[...document.querySelectorAll("[data-recipe-prompt]")].map((b) => b.textContent)`;
	try {
		await page.open(`/w/${made.path.slice(0, 2).join("/")}?app=pi.coding.app`);
		await page.browser.wait(`document.querySelector("[data-recipe-prompt]") !== null`);
		assert.deepEqual(await page.browser.evaluate(prompts), ["Write a one-page brief"]);
		await page.browser.screenshot(`${SHOT}/prompts.png`);
		await page.browser.evaluate(`document.querySelector("[data-recipe-prompt]").click()`);
		await page.browser.wait(`document.querySelector("[data-composer-field]").textContent.includes("Write a one-page brief about our new release.")`);
		await page.browser.screenshot(`${SHOT}/prompt-picked.png`);
		await page.open(`/w/${made.path.join("/")}?app=pi.coding.app`);
		await page.browser.wait(`document.querySelector("[data-coding-session] [data-composer-field]") !== null`);
		assert.deepEqual(await page.browser.evaluate(prompts), [], "a conversation already begun offers none");
	} finally {
		await page.close(context);
	}
});

/** The demo Recipe with a check on tool calls, and 11 skills and 11 subagents, one more than its page lists in full. */
function longRecipe() {
	const folder = mkdtempSync(join(tmpdir(), "long-recipe-"));
	cpSync(FOLDER, folder, { recursive: true });
	const names = (word: string, count: number) => Array.from({ length: count }, (_, i) => `${word}-${i + 1}`);
	for (const name of names("scan", 9)) {
		mkdirSync(join(folder, "skills", name));
		writeFileSync(join(folder, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Scans.\n---\nScan.\n`);
	}
	const reviewer = readFileSync(join(folder, "agents/reviewer.yaml"), "utf8");
	for (const name of names("helper", 10)) writeFileSync(join(folder, "agents", `${name}.yaml`), reviewer.replace("name: reviewer", `name: ${name}`));
	writeFileSync(join(folder, "extensions/gate.mjs"), `export default (pi) => pi.on("tool_call", () => {});\n`);
	const manifest = readFileSync(join(folder, "package.json"), "utf8");
	writeFileSync(join(folder, "package.json"), manifest.replace('"extensions/word-count.ts"', '"extensions/word-count.ts", "extensions/gate.mjs"'));
	const items = (of: string[]) => of.map((name) => `  - ${name}\n`).join("");
	const agent = readFileSync(join(folder, "agents/agent.yaml"), "utf8");
	writeFileSync(join(folder, "agents/agent.yaml"), agent.replace("  - build-draft\n", `  - build-draft\n${items(names("scan", 9))}`).replace("  - reviewer\n", `  - reviewer\n${items(names("helper", 10))}`));
	return folder;
}

it("shows what a Recipe brings on its page, or why it does not load", { skip: BROWSER_SKIP }, async () => {
	let made: any, server: any, owner: any;
	const long = longRecipe();
	const page: any = await openPage({
		plugins: [ROOT, TEST_MODEL_PROVIDER],
		viewport: { width: 1280, height: 1100, phone: false },
		as: async (s: any) => {
			server = s;
			owner = await machineOwner(s, context);
			made = await setUp(s, owner, ["Done."]);
			return { ...owner, name: "Anna" };
		},
	} as any, context);
	try {
		await page.open(`/w/${made.path.slice(0, 2).join("/")}/t/${made.recipe.thing}?app=pi.coding.app`);
		await page.browser.wait(`document.querySelector("[data-recipe-about]") !== null`);
		await page.browser.screenshot(`${SHOT}/recipe-page.png`);
		const text = await page.browser.evaluate(`document.querySelector("[data-recipe-about]").textContent`);
		for (const shown of ["build-outline", "build-draft", "reviewer", "Write a one-page brief", "word_count"]) assert.ok(text.includes(shown), `${shown} in ${text}`);
		assert.ok(text.indexOf("reviewer") < text.indexOf("Write a one-page brief"), "the subagents come right after the agent");
		assert.ok(text.startsWith("Agentagent"), `no warning: ${text}`);
		const shows = (text: string) => page.browser.wait(`document.querySelector("[data-recipe-about]")?.textContent.includes("${text}")`);
		const choose = (label: string) => page.browser.evaluate(`[...document.querySelectorAll("[data-recipe-about] button")].find((b) => b.textContent.startsWith("${label}")).click()`);
		await setFolder(server, owner, made.recipe, long);
		await shows("Skills (11)");
		await shows("gate.mjs");
		await page.browser.screenshot(`${SHOT}/recipe-long.png`);
		const short = await page.browser.evaluate(`document.querySelector("[data-recipe-about]").textContent`);
		for (const hidden of ["build-outline", "scan-1", "helper-10"]) assert.ok(!short.includes(hidden), `${hidden} in ${short}`);
		await choose("build");
		await shows("build-outline");
		await choose("Show all");
		await shows("helper-10");
		await setFolder(server, owner, made.recipe, "/not/there");
		await page.browser.wait(`document.querySelector("[data-recipe-error]") !== null`);
		await page.browser.screenshot(`${SHOT}/recipe-error.png`);
	} finally {
		rmSync(long, { recursive: true, force: true });
		await page.close(context);
	}
});
