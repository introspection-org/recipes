import { recipesPlugin } from "./plugin.ts";

export const messages = recipesPlugin.messages({
	en: { kindTitle: "Recipe", tickRead: "Use", tickEdit: "Edit", folder: "Recipe folder (full path; add #name to pick an agent)", save: "Save", skip: "Skip", requestTitle: "Question", send: "Send", reply: "Or type your own reply",
		reviewTitle: "Review", approve: "Approve", change: "Request changes", comment: "Comment (optional)", whatChange: "What should change?",
		needsComment: "Say what should change.", submit: "Submit review", tooLong: "This file is too long to show whole, so it can't be approved here.",
		showedFile: "Showed a file", showingFile: "Showing a file", open: "Open", ranAgent: "Ran an agent", runningAgent: "Running an agent" },
});
