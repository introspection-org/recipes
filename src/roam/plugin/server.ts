import { type Ctx, defineFacet, type IdOf, map, method, obj, type PiRoamPrincipal, str, type ThingId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { admitOwner, ConfigFiles, makeThing, serveRequestTypes, thingServer, Things } from "@earendil-works/pi-roam/v1/server";
import { aboutRecipe, recipeMcp, recipePrompts } from "@introspection-ai/recipes/roam";
import { AskQuestions, OpenPage, RecipeAbout, RecipeKind, RecipePrompts, ReviewArtifacts } from "./contract.ts";
import { recipesPlugin } from "./plugin.ts";
import { RecipesFile, serveProjects } from "./projects.ts";

const Folder = recipesPlugin.thingValue(RecipeKind, "folder", { version: 1, schema: str(), empty: "" });
/** The Roam MCP servers made for a Recipe, by the Recipe's id for each. */
const Servers = recipesPlugin.thingValue(RecipeKind, "mcp-servers", {
	version: 1,
	schema: map(obj({ thing: str(), url: str() })),
	empty: {},
});

/** Where a Recipe lives, which is not where a session holds it from. */
const Home = recipesPlugin.thingValue(RecipeKind, "home", { version: 1, schema: str(), empty: "" });

/** Keeps a Recipe's MCP servers in step with it: one object for each Recipe, whoever holds it. */
const RecipeServers = recipesPlugin.local("mcp-servers-of", {
	version: 1,
	params: { recipe: str() },
	members: { sync: method(obj({})), clear: method(obj({})) },
});

export default defineFacet((host, self) => {
	serveRequestTypes(self, [AskQuestions, OpenPage, ReviewArtifacts]);
	self.contribute(ConfigFiles, [RecipesFile]);
	serveProjects(host);
	host.serve(RecipePrompts, ({ recipe }, _principal, _admitted, self) => ({ prompts: self.derive([self.writable(recipe)], ([source]) => promptsOf(source)) }), { admit: admitOwner });
	host.serve(RecipeServers, ({ recipe }, self) => {
		const thing = recipe as IdOf<typeof RecipeKind>;
		const [folder, home, servers] = [Folder.at(self, thing), Home.at(self, thing), Servers.at(self, thing)];
		let last: Promise<unknown> = Promise.resolve();
		const keep = (source: () => string, ctx: Ctx<PiRoamPrincipal>) => {
			const run = async () => {
				if (home.value.value === "") return null;
				const kept = servers.value.value;
				const now = await syncServers({ recipe, workspace: home.value.value as WorkspaceId, folder: source(), kept }, ctx);
				if (JSON.stringify(now) !== JSON.stringify(kept)) await servers.update(() => now, ctx);
				return null;
			};
			const next = last.then(run, run);
			last = next;
			return next;
		};
		return { sync: (_, ctx) => keep(() => folder.value.value, ctx), clear: (_, ctx) => keep(() => "", ctx) };
	});
	host.serve(RecipeAbout, ({ recipe }, _principal, _admitted, self) => ({ about: self.derive([self.writable(recipe)], ([source]) => aboutOf(source)) }), { admit: admitOwner });
	thingServer(host, RecipeKind, {
		values: [Folder, Servers, Home],
		implement: ({ thing, workspace, self }) => {
			const stored = Folder.at(self, thing);
			const home = Home.at(self, thing);
			const servers = self.get(RecipeServers, { recipe: thing });
			// Also on a restart, which is how an edited Recipe is read again.
			self.onLive(async (ctx) => void (await servers.sync({}, ctx)));
			return {
				folder: () => stored.value,
				setFolder: async ({ folder }, ctx) => {
					// A Recipe added before the plugin kept its home is given one from its settings page.
					if (home.value.value === "") await home.update(() => workspace, ctx);
					await stored.update(() => folder, ctx);
					await servers.sync({}, ctx);
					return null;
				},
			};
		},
		making: async ({ thing, workspace, input }, ctx) => {
			await Home.start(thing, workspace, ctx);
			if (input.folder !== undefined) await Folder.start(thing, input.folder, ctx);
		},
		deleted: async (thing, ctx) => void (await (await ctx.get(RecipeServers, { recipe: thing })).clear({}, ctx)),
	});
});

function aboutOf(recipe: string) {
	try {
		return aboutRecipe(recipe);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** None for a Recipe that does not load: the worker tells the user why. */
function promptsOf(recipe: string) {
	try {
		return recipe === "" ? [] : recipePrompts(recipe);
	} catch {
		return [];
	}
}

type Kept = Readonly<Record<string, { thing: string; url: string }>>;

/** Makes a Roam MCP server beside the Recipe for each one it declares, and removes those it no longer does. */
async function syncServers(
	{ recipe, workspace, folder, kept }: { recipe: string; workspace: WorkspaceId; folder: string; kept: Kept },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<Kept> {
	let declared: ReadonlyMap<string, { url: string }> = new Map();
	try {
		if (folder !== "") declared = recipeMcp(folder).servers;
	} catch {
		// The worker tells the user why a Recipe does not load. Its servers stay until it does.
		return kept;
	}
	const things = await ctx.get(Things, {});
	for (const [id, { thing, url }] of Object.entries(kept)) {
		if (declared.get(id)?.url !== url) await things.remove({ thing: thing as ThingId }, ctx);
	}
	const made: Record<string, { thing: string; url: string }> = {};
	for (const [id, { url }] of declared) {
		const input = { transport: { kind: "http" as const, url } };
		const by = { kind: "plugin", plugin: recipesPlugin.name } as const;
		const key = `${recipesPlugin.id("mcp")}:${recipe}:${id}`;
		made[id] = { thing: (await makeThing(things, McpServerKind, { workspace, name: id, input, by, key }, ctx)).thing, url };
	}
	return made;
}
