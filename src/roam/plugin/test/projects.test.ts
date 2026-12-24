import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type ThingId, ThingsList, until } from "@earendil-works/pi-roam/v1";
import { ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { owner as machineOwner, testServer } from "@earendil-works/pi-roam/v1/testing";
import { RecipeKind, RecipeLaunch } from "../contract.ts";
import { as, FOLDER, setFolder } from "./e2e.ts";
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

it("makes the project the file asks for once, and again only when asked again", async () => {
	let t = await testServer({ plugins: [ROOT] }, context);
	const folder = await mkdtemp(join(tmpdir(), "recipes-project-"));
	const key = `${FOLDER} in ~${folder}`;
	const at = `/projects/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
	const ask = async (asked: string, where = folder) => {
		await writeFile(
			join(t.dataDir, "introspection.recipes.json"),
			JSON.stringify({ projects: { [key]: { folder: where, recipe: FOLDER, name: "briefs: Operator", asked } } }),
		);
		return check();
	};
	const check = async () => {
		const { files } = await (await t.host.registry(ServerRuntime, context)).value.config.check(context);
		const file = files.find(({ name }) => name === "introspection.recipes.json")!;
		return file.entries.find((entry) => entry.at === at)!;
	};
	const pageOf = (entry: Awaited<ReturnType<typeof check>>) => (entry.effective as { page: string } | undefined)?.page;
	try {
		const failed = await ask("1", join(folder, "missing"));
		assert.equal(failed.status, "not-applied");
		const first = await ask("2");
		assert.equal(first.status, "applied");
		assert.match(pageOf(first)!, /^\/w\/[^/]+\/[^/]+\?app=pi\.coding\.app$/);
		assert.equal(pageOf(await ask("3")), pageOf(first));
		t = await t.restart(context);
		assert.equal(pageOf(await check()), pageOf(first));
		const recipe = await as(t, await machineOwner(t, context), async (ctx: any) => {
			const { list } = await ctx.get(ThingsList, { workspace: pageOf(first)!.split(/[/?]/)[3], kind: RecipeKind.name, from: "" });
			return ((await until(list, (it: any) => it.rows.length > 0, ctx)) as any).rows[0].thing as ThingId;
		});
		const owner = await machineOwner(t, context);
		const at = { workspace: pageOf(first)!.split(/[/?]/)[3], thing: recipe };
		const folderNow = () => as(t, owner, async (ctx: any) => (await ctx.get(RecipeKind.contract, at) as any).folder.value);
		await setFolder(t, owner, at, folder);
		await check();
		assert.equal(await folderNow(), folder, "a change in its settings stays until it is asked for again");
		assert.equal(pageOf(await ask("3b")), pageOf(first));
		assert.equal(await folderNow(), FOLDER);
		await t.host.root(async (ctx) => (await ctx.get(Things, {})).remove({ thing: recipe }, ctx), context);
		t = await t.restart(context);
		assert.equal(pageOf(await check()), undefined);
		const again = pageOf(await ask("4"));
		assert.ok(again !== undefined && again !== pageOf(first));
		// The Mac app is taken to a launch once, and never to an old one.
		const take = () => as(t, owner, async (ctx: any) => (await ctx.get(RecipeLaunch, {})).take({}, ctx));
		assert.equal(await take(), null);
		const now = new Date().toISOString();
		assert.equal(pageOf(await ask(now)), again);
		assert.equal(await take(), again);
		assert.equal(await take(), null);
		assert.equal(pageOf(await ask(now)), again);
		assert.equal(await take(), null, "the same launch read again is no new one");
	} finally {
		await t.close(context);
	}
});
