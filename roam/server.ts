import { defineFacet, str } from "@earendil-works/pi-roam/v1";
import { serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import { AskQuestions, RecipeKind, ReviewArtifacts } from "./contract.ts";
import { recipesPlugin } from "./plugin.ts";

const Folder = recipesPlugin.thingValue(RecipeKind, "folder", { version: 1, schema: str(), empty: "" });

export default defineFacet((host, self) => {
	serveRequestTypes(self, [AskQuestions, ReviewArtifacts]);
	thingServer(host, RecipeKind, {
		values: [Folder],
		implement: ({ thing, self }) => {
			const stored = Folder.at(self, thing);
			return {
				folder: () => stored.value,
				setFolder: ({ folder }, ctx) => stored.update(() => folder, ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			if (input.folder !== undefined) await Folder.start(thing, input.folder, ctx);
		},
	});
});
