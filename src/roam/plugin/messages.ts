import { recipesPlugin } from "./plugin.ts";

export const messages = recipesPlugin.messages({
	en: { kindTitle: "Recipe", agent: "Agent", skills: "Skills", showAll: "Show all", unchecked: "This Recipe's checks on tool calls do not run in Roam", uncheckedNote: "The agent works without them here. Run it in the terminal if you rely on them:", prompts: "Starting prompts", subagents: "Subagents", tools: "Tools", servers: "MCP servers", cannotRun: "Not available in Roam", notLoaded: "This Recipe does not load", source: "Folder", tickRead: "Use", tickEdit: "Edit", folder: "Recipe folder (full path; add #name to pick an agent)", save: "Save", skip: "Skip", requestTitle: "Question", send: "Send", next: "Next", skipped: "Skipped", reply: "Or type your own answer",
		reviewTitle: "Review", approve: "Approve", approveWith: "Approve with a comment", change: "Request changes", comment: "Comment", whatChange: "What should change?", back: "Back",
		summary: "Submit", approved: "Approved", approvedWith: "Approved with comments", unreviewed: "Not reviewed", changesRequested: "Changes requested", notReviewed: "Not reviewed, so not approved", approveRest: "Approve the rest and submit",
		needsComment: "Say what should change.", submit: "Submit review", tooLong: "This file is too long to show whole, so it can't be approved here.",
		showedFile: "Showed a file", showingFile: "Showing a file", open: "Open", openTitle: "Introspection", done: "Done", notNow: "Not now", returns: "This closes by itself when you choose Return to agent on that page.", findIt: "Do this in the Introspection dashboard, then come back here.", sharedPage: "Shared a page", sharingPage: "Making a link", ranAgent: "Ran an agent", runningAgent: "Running an agent" },
});
