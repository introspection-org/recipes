import { imageLinks, Markdown, type MarkdownComponents, type MarkdownParagraphProps } from "@earendil-works/elanor-markdown/react";
import { Button, Checkbox, Field, Form, Input, Radio, SelectionControlAndLabel, Stack, Strong, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, type Static, Translations } from "@earendil-works/pi-roam/v1";
import { AddIcon, ErrorLine, requestForm, type RequestFormProps, thingPage, type ThingSettingsProps, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useState } from "react";
import { AskQuestions, plain, RecipeKind, RecipeStep } from "./contract.ts";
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

const Bare = ({ children }: { readonly children?: ReactNode }) => <>{children}</>;

const Paragraph = ({ children }: MarkdownParagraphProps) => <Text>{children}</Text>;

/** A question's Markdown in the form's own type; a picture shows as a link, so nothing loads by itself. */
const QUESTION: Partial<MarkdownComponents> = { ...imageLinks, root: Bare, paragraph: Paragraph };

/** An option's, where only a line of text fits. */
const INLINE: Partial<MarkdownComponents> = { ...imageLinks, root: Bare, paragraph: Bare };

function QuestionsForm({ input, draft, setDraft, canAnswer, pending, answer, decline }: Props) {
	const { t } = useMessages(messages);
	if (!canAnswer) return null;
	const now = draft ?? { answers: {} };
	const toggle = (q: Props["input"]["questions"][number], label: string) => {
		const had = now.answers[q.header] ?? [];
		const next = q.multiSelect ? (had.includes(label) ? had.filter((l) => l !== label) : [...had, label]) : [label];
		setDraft({ ...now, answers: { ...now.answers, [q.header]: next } });
	};
	const [only] = input.questions;
	// Roam's card already shows a lone question as its title; repeat it only when its Markdown says more.
	const titled = input.questions.length === 1 && only !== undefined && plain(only.question) === only.question.trim();
	const send = () => void answer(now.reply ? now : { answers: now.answers });
	return (
		<Form onFormSubmit={send}>
		<Stack align="stretch" gap="large">
			{input.questions.map((q) => {
				const picked = now.answers[q.header] ?? [];
				const options = q.options.map((o) => (
					<SelectionControlAndLabel
						key={o.label}
						data-option={o.label}
						control={
							q.multiSelect ? (
								<Checkbox.Root checked={picked.includes(o.label)} disabled={pending} onCheckedChange={() => toggle(q, o.label)}>
									<Checkbox.Indicator />
								</Checkbox.Root>
							) : (
								<Radio.Root value={o.label}>
									<Radio.Indicator />
								</Radio.Root>
							)
						}
					>
						<Field.Root>
							<Strong>
								<Markdown components={INLINE} text={o.label} />
							</Strong>
							{o.description ? (
								<Field.Description>
									<Markdown components={INLINE} text={o.description} />
								</Field.Description>
							) : null}
						</Field.Root>
					</SelectionControlAndLabel>
				));
				return (
					<Stack key={q.header} align="stretch" gap="medium">
						{titled ? null : (
							<Stack align="stretch" gap="xxSmall">
								{input.questions.length === 1 ? null : <Strong>{plain(q.header)}</Strong>}
								<Markdown breaks components={QUESTION} text={q.question} />
							</Stack>
						)}
						{q.multiSelect ? (
							<Stack align="stretch" aria-label={plain(q.question)} gap="medium" role="group">
								{options}
							</Stack>
						) : (
							<Radio.Group aria-label={plain(q.question)} disabled={pending} onValueChange={(label) => toggle(q, String(label))} value={picked[0] ?? ""}>
								<Stack align="stretch" gap="medium">
									{options}
								</Stack>
							</Radio.Group>
						)}
					</Stack>
				);
			})}
			<Field.Root>
				<TextArea aria-label={t("reply")} disabled={pending} placeholder={t("reply")} rows={1} value={now.reply ?? ""} onValueChange={(reply) => setDraft({ ...now, reply })} />
			</Field.Root>
			<Stack direction="row" gap="small">
				<Button data-send-answers pending={pending} type="submit">{t("send")}</Button>
				<Button disabled={pending} hierarchy="tertiary" onClick={() => void decline()}>{t("skip")}</Button>
			</Stack>
		</Stack>
		</Form>
	);
}
