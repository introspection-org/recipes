import {
	arr, bool, editor, map, method, nul, obj, oneOf, opt, participant, Session, SessionId, str, union, viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { recipesPlugin } from "./plugin.ts";

/** Markdown as one plain line, for the places Roam shows a request as text: its card's title and the Inbox. */
export const plain = (markdown: string) =>
	markdown
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+/gm, "")
		.replace(/(\*\*|__|~~|`+)(.+?)\1/g, "$2")
		.replace(/(?<![\w*])\*([^\s*][^*]*)\*(?![\w*])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();

export const RecipeKind = recipesPlugin.thing("recipe", {
	version: 1,
	make: { atLeast: editor },
	state: { folder: str() },
	methods: { setFolder: method(obj({ folder: str() })) },
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["folder"], atLeast: viewer },
		edit: { label: messages.message("tickEdit"), for: "people", gives: ["read", "setFolder"], atLeast: editor },
	},
	input: obj({ folder: opt(str()) }),
});

export const Questions = arr(
	obj({
		question: str(),
		header: str(),
		options: arr(obj({ label: str(), description: opt(str()) }), { min: 2, max: 4 }),
		multiSelect: opt(bool()),
	}),
	{ min: 1, max: 4 },
);

export const AskQuestions = recipesPlugin.request("ask", {
	version: 1,
	input: obj({ questions: Questions }),
	answer: obj({ answers: map(arr(str())), reply: opt(str()) }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("requestTitle"),
	describe: ({ questions }) => (questions.length === 1 ? plain(questions[0]!.question) : questions.map(({ header }) => plain(header)).join(" · ")),
	waiting: "Waiting for a person to answer",
});

/** The files under review as our `reviewInterruptItems` cuts them, so an answering page needs no file access. */
export const ReviewItems = arr(
	obj({ path: str(), label: str(), section: opt(str()), content: str(), sha256: union([str(), nul()]), truncated: opt(bool()) }),
	{ min: 1, max: 20 },
);

export const ReviewArtifacts = recipesPlugin.request("review", {
	version: 1,
	input: obj({ title: str(), items: ReviewItems }),
	answer: obj({
		reviews: arr(obj({ path: str(), decision: oneOf("approved", "changes_requested", "not_reviewed"), comment: opt(str()), opened: bool() })),
	}),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,
	notice: false,
	title: messages.message("reviewTitle"),
	describe: ({ title }) => plain(title),
	waiting: "Waiting for a person to review",
});

export const StepValue = union([
	nul(),
	obj({ phase: opt(str()), steps: arr(obj({ name: str(), state: oneOf("done", "current", "todo") })) }),
]);

export const RecipeStep = recipesPlugin.remote("step", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: { step: StepValue },
	ticks: { read: { gives: ["step"] } },
});
