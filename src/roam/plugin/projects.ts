// The projects `introspection.recipes.json` asks for: `introspection operator --roam` writes it, then reads what became of
// its entry from `pi-roam config check --json`.
import {
	contribute, type Ctx, type FacetHost, type IdOf, map, method, nul, obj, opt, type PiRoamPrincipal, reportError, str, type ThingId, type TypedPath, union, withTicks, type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { admitOwner, type ConfigEntryReport, configFile, defineConfigFile, makeThing, makeWorkspace, shownValue, Things } from "@earendil-works/pi-roam/v1/server";
import { RecipeKind, RecipeLaunch } from "./contract.ts";
import { recipesPlugin } from "./plugin.ts";

const REPORTER = recipesPlugin.id("projects");

/** A Recipe, as its own setting takes it, to run in `folder`. A deleted project is made again once `asked` changes. */
const Entry = obj({ folder: str(), recipe: str(), name: str({ min: 1, max: 200 }), asked: str() });

export const RecipesFile = defineConfigFile({
	name: "introspection.recipes.json",
	format: "json",
	schema: obj({ projects: opt(map(Entry)) }),
	display: { "/projects/*": "present" },
	reporters: [REPORTER],
});

const Made = recipesPlugin.document("projects", {
	version: 1,
	schema: map(obj({ project: str(), recipe: str(), asked: str() })),
	initial: () => ({}),
	persist: true,
	checkpointWhen: () => true,
});

const Launch = recipesPlugin.document("launch", {
	version: 1,
	schema: obj({ last: union([nul(), obj({ page: str(), asked: str() })]) }),
	initial: () => ({ last: null }),
	persist: true,
	checkpointWhen: () => true,
});

/** How long a launch waits for the Mac app to start. */
const LAUNCH_MS = 60_000;

const Page = obj({ page: str() });

const Projects = recipesPlugin.local("projects-of", {
	version: 1,
	params: {},
	members: {
		/** Makes the project for the file's entry `key` once; its page's address, or null if it was deleted since. */
		keep: method(obj({ key: str(), folder: str(), recipe: str(), name: str(), asked: str() }), union([nul(), str()])),
		launched: union([nul(), str()]),
		take: method(obj({}), union([nul(), str()])),
	},
});

export function serveProjects(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(Projects, (_params, self) => {
		const made = self.document(Made);
		const launch = self.document(Launch);
		let last: Promise<unknown> = Promise.resolve();
		const keep = async (
			{ key, folder, recipe, name, asked }: { key: string; folder: string; recipe: string; name: string; asked: string },
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			const things = await ctx.get(Things, {});
			const pi = await things.pi({}, ctx);
			const page = (project: string) => `/w/${pi}/${project}?app=pi.coding.app`;
			const known = made.value[key];
			if (known !== undefined) {
				if ((await things.nameOf({ thing: known.recipe as ThingId }, ctx)) !== null) {
					if (known.asked !== asked) {
						// Its settings may have been given another Recipe since.
						const kept = withTicks(await ctx.get(RecipeKind.contract, { workspace: known.project as WorkspaceId, thing: known.recipe as IdOf<typeof RecipeKind> }), "edit");
						await kept!.setFolder({ folder: recipe }, ctx);
						await made.change((draft) => void (draft[key]!.asked = asked), ctx);
						await launch.change((draft) => void (draft.last = { page: page(known.project), asked }), ctx);
					}
					return page(known.project);
				}
				if (known.asked === asked) return null;
			}
			const by = { kind: "person", person: await things.owner({}, ctx) } as const;
			const { workspace: project } = await makeWorkspace(things, Project, { workspace: pi, name, input: { folder: folder as TypedPath }, by }, ctx);
			const { thing } = await makeThing(things, RecipeKind, { workspace: project, name: "Recipe", input: { folder: recipe }, by }, ctx);
			await made.change((draft) => void (draft[key] = { project, recipe: thing, asked }), ctx);
			await launch.change((draft) => void (draft.last = { page: page(project), asked }), ctx);
			return page(project);
		};
		return {
			keep: (args, ctx) => {
				const run = () => keep(args, ctx);
				const next = last.then(run, run);
				last = next;
				return next;
			},
			launched: self.derive([launch], ([{ last: now }]) => now?.asked ?? null),
			take: async (_, ctx) => {
				const now = launch.value.last;
				if (now === null) return null;
				await launch.change((draft) => void (draft.last = null), ctx);
				return Date.now() - Date.parse(now.asked) < LAUNCH_MS ? now.page : null;
			},
		};
	});
	host.serve(
		RecipeLaunch,
		(_params, _principal, _admitted, self) => {
			const projects = self.get(Projects, {});
			return { asked: projects.launched, take: (_, ctx) => projects.take({}, ctx) };
		},
		{ admit: admitOwner },
	);
	contribute(host, REPORTER, (own) => {
		const file = configFile(own, RecipesFile);
		own.on(own.follow(file.attach), async ({ value: state }, ctx) => {
			const layer = state.layers.pi;
			const wanted = layer.kind === "read" ? (layer.value.projects ?? {}) : {};
			const entries: ConfigEntryReport[] = [];
			const projects = await ctx.get(Projects, {});
			for (const [key, entry] of Object.entries(wanted)) {
				if (!file.current(state.generation)) return;
				const at = `/projects/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
				try {
					const page = await projects.keep({ key, ...entry }, ctx);
					entries.push(
						page === null
							? { at, layer: "pi", status: "not-applied", text: "its project was deleted" }
							: { at, layer: "pi", status: "applied", effective: shownValue({ page }, Page), text: "its project is ready" },
					);
				} catch (error) {
					reportError("introspection.recipes: a project could not be made", error, ctx);
					entries.push({ at, layer: "pi", status: "not-applied", text: "its project could not be made: see pi-roam's log" });
				}
			}
			file.report({ generation: state.generation, reporter: REPORTER, entries });
		});
	});
}
