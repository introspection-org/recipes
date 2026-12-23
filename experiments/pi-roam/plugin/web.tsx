import { Button, Input, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, type Static, Translations } from "@earendil-works/pi-roam/v1";
import { AddIcon, ErrorLine, requestForm, type RequestFormProps, thingPage, type ThingSettingsProps, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useState } from "react";
import { AskQuestions, RecipeKind, RecipeStep } from "./contract.ts";
import { messages } from "./messages.ts";
import { recipesPlugin } from "./plugin.ts";

type Props = RequestFormProps<Static<typeof AskQuestions.input>, Static<typeof AskQuestions.answer>>;

export default defineFacet((_host, self) => {
	thingPage(self, RecipeKind, { title: messages.message("kindTitle"), icon: AddIcon, views: [], configuration: true, settings: { component: FolderSetting, read: ["folder"] } });
	requestForm(self, AskQuestions, QuestionsForm);
	composerPart(self, { slot: "below", part: recipesPlugin.id("phases"), component: PhasesPart });
	self.contribute(Translations, messages.translations);
});

function FolderSetting({ held, readOnly }: ThingSettingsProps<typeof RecipeKind, readonly ["folder"]>) {
	const { t } = useMessages(messages);
	const action = useAction(held);
	const [draft, setDraft] = useState<string>();
	const edit = readOnly ? undefined : held.can.edit;
	if (edit === undefined) return <Text>{held.data.folder}</Text>;
	return (
		<Stack gap="xSmall">
			<Input aria-label={t("folder")} placeholder={t("folder")} value={draft ?? held.data.folder} onChange={(event) => setDraft(event.currentTarget.value)} />
			<Button pending={action.pending} onClick={() => action.run((ctx) => edit.setFolder({ folder: (draft ?? held.data.folder).trim() }, ctx))}>{t("save")}</Button>
			<ErrorLine text={action.error} />
		</Stack>
	);
}

const MARK = { done: "✓", current: "▸", todo: "○" };

function PhasesPart({ where }: ComposerButtonProps) {
	return where?.session === undefined ? null : <Phases session={where.session} />;
}

function Phases({ session }: { readonly session: SessionId }) {
	const hold = useHeld(RecipeStep, { session }, ["step"]);
	const step = hold.kind === "ready" ? hold.held.data.step : null;
	if (!step) return null;
	return <Text data-recipe-step>{`${step.phase ?? ""} ${step.steps.map((s) => `${MARK[s.state]} ${s.name}`).join(" ")}`}</Text>;
}

function QuestionsForm({ input, draft, setDraft, canAnswer, pending, answer, decline }: Props) {
	const { t } = useMessages(messages);
	if (!canAnswer) return null;
	const now = draft ?? { answers: {} };
	const toggle = (q: Props["input"]["questions"][number], label: string) => {
		const had = now.answers[q.header] ?? [];
		const next = q.multiSelect ? (had.includes(label) ? had.filter((l) => l !== label) : [...had, label]) : [label];
		setDraft({ ...now, answers: { ...now.answers, [q.header]: next } });
	};
	return (
		<Stack align="stretch" gap="medium">
			{input.questions.map((q) => (
				<Stack key={q.header} align="stretch" gap="xSmall">
					<Text>{`${q.header} · ${q.question}`}</Text>
					{q.options.map((o) => (
						<label key={o.label} data-option={o.label}>
							<input
								type={q.multiSelect ? "checkbox" : "radio"}
								name={q.header}
								checked={(now.answers[q.header] ?? []).includes(o.label)}
								onChange={() => toggle(q, o.label)}
							/>
							{` ${o.label}${o.description ? ` — ${o.description}` : ""}`}
						</label>
					))}
				</Stack>
			))}
			<TextArea aria-label={t("reply")} placeholder={t("reply")} rows={1} value={now.reply ?? ""} onValueChange={(reply) => setDraft({ ...now, reply })} />
			<Button data-send-answers pending={pending} onClick={() => answer(now.reply ? now : { answers: now.answers })}>{t("send")}</Button>
			<Button pending={pending} onClick={() => decline()}>Skip</Button>
		</Stack>
	);
}
