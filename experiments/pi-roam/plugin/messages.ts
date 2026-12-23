import { recipesPlugin } from "./plugin.ts";

export const messages = recipesPlugin.messages({
	en: { kindTitle: "Recipe", tickRead: "Use", tickEdit: "Edit", folder: "Recipe folder (full path; add #name to pick an agent)", save: "Save", skip: "Skip", requestTitle: "Question", send: "Send", reply: "Or type your own reply" },
});
