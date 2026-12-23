import {
	arr, bool, editor, map, method, nul, obj, oneOf, opt, participant, Session, SessionId, str, union, viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { recipesPlugin } from "./plugin.ts";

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
	describe: ({ questions }) => questions.map(({ question }) => question).join(" "),
	waiting: "Waiting for a person to answer",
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
