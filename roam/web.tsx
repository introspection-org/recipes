import { imageLinks, Markdown, type MarkdownComponents, type MarkdownParagraphProps } from "@earendil-works/elanor-markdown/react";
import { Button, ButtonLink, Checkbox, Field, FileCard, Form, Input, Notice, Radio, ScrollArea, SelectionControlAndLabel, Stack, Strong, Tabs, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, type Static, Translations } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AddIcon, DescriptionIcon, Components, componentOf, SmartToyIcon, ErrorLine, requestForm, type RequestFormProps, thingPage, type ThingSettingsProps, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { type ComposerButtonProps, ComposerFooterView, type ComposerFooterViewProps, composerPart, type ItemCall, toolCard, useOpenConversation, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ArtifactReview, tabName } from "../dist/review.js";
import { createPortal } from "react-dom";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AskQuestions, OpenPage, RecipeKind, RecipeStep, ReviewArtifacts, type StepValue } from "./contract.ts";
import { messages } from "./messages.ts";
import { recipesPlugin } from "./plugin.ts";

type Props = RequestFormProps<Static<typeof AskQuestions.input>, Static<typeof AskQuestions.answer>>;

export default defineFacet((_host, self) => {
	thingPage(self, RecipeKind, { title: messages.message("kindTitle"), icon: AddIcon, views: [], configuration: true, settings: { component: FolderSetting, read: ["folder"] } });
	requestForm(self, AskQuestions, QuestionsForm);
	requestForm(self, ReviewArtifacts, ReviewForm);
	toolCard(self, "show_artifact", {
		describe: () => ({ kind: "file", verb: messages.message("showedFile") }),
		running: () => ({ kind: "file", verb: messages.message("showingFile") }),
		standalone: true,
		item: ShownFile,
		arrived: ({ details }, { side }) => {
			const shown = shownFile(details);
			if (shown) side?.open(FilePane, shown.spot, { focus: false });
		},
	});
	requestForm(self, OpenPage, OpenForm);
	toolCard(self, "introspection_open", {
		describe: () => ({ kind: "tool", verb: messages.message("sharedPage") }),
		running: () => ({ kind: "tool", verb: messages.message("sharingPage") }),
		standalone: true,
		item: SharedPage,
	});
	toolCard(self, "agent", {
		describe: () => ({ kind: "agent", verb: messages.message("ranAgent") }),
		running: () => ({ kind: "agent", verb: messages.message("runningAgent") }),
		standalone: true,
		item: RanAgent,
	});
	self.contribute(Components, [componentOf(ComposerFooterView, FooterWithPhases, { replaces: true })]);
	composerPart(self, { slot: "footer", part: recipesPlugin.id("phases"), component: PhasesPart });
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

const MARK = { done: "✓", current: "▸", todo: "◦" };

function PhasesPart({ where }: ComposerButtonProps) {
	const mark = useRef<HTMLSpanElement>(null);
	const [spot, setSpot] = useState<Element | null>(null);
	useEffect(() => setSpot(mark.current?.closest("[data-composer-footer]")?.querySelector("[data-phases-spot]") ?? null), []);
	if (where?.session === undefined) return null;
	return (
		<>
			<span ref={mark} hidden />
			{spot && createPortal(<Phases session={where.session} />, spot)}
		</>
	);
}

function Phases({ session }: { readonly session: SessionId }) {
	const hold = useHeld(RecipeStep, { session }, ["step"]);
	const step = hold.kind === "ready" ? hold.held.data.step : null;
	if (!step) return null;
	return <PhaseLine step={step} />;
}

/** The width of the scroll area's faded edge, with a little room. */
const FADE = 28;

/** One line however many steps there are: it scrolls sideways, starting at the current step. */
function PhaseLine({ step }: { readonly step: NonNullable<Static<typeof StepValue>> }) {
	const view = useRef<HTMLDivElement>(null);
	const at = step.steps.findIndex(({ state }) => state === "current");
	useEffect(() => {
		const box = view.current;
		if (box === null) return;
		const follow = new ResizeObserver(() => {
			const current = box.querySelector<HTMLElement>("[data-current]");
			// Centred where it fits; else its mark stays clear of the faded edge.
			if (current) box.scrollLeft = current.offsetLeft - Math.max(FADE, (box.clientWidth - current.offsetWidth) / 2);
		});
		follow.observe(box);
		return () => follow.disconnect();
	}, [at, step.steps.length]);
	return (
		<ScrollArea.Root style={{ minWidth: 0 }}>
			<ScrollArea.Viewport ref={view} aria-label={step.phase} data-recipe-step fade>
				<ScrollArea.Content style={{ padding: 0 }}>
					<Text style={{ font: "var(--semantic-typography-ui-secondary)", whiteSpace: "nowrap" }}>
						{step.phase}
						{step.steps.map((s) => <span key={s.name} data-current={s.state === "current" ? "" : undefined}>{` ${MARK[s.state]} ${s.name}`}</span>)}
					</Text>
				</ScrollArea.Content>
			</ScrollArea.Viewport>
		</ScrollArea.Root>
	);
}

/**
 * Roam's footer with a spot right of the model that takes only the room left, so the phases never add a line. A footer
 * part of ours knows the session but would sit left of the model at its full width, so it draws into this spot.
 */
function FooterWithPhases({ BuiltIn, pickers, ...rest }: ComposerFooterViewProps) {
	return (
		<>
			<Stack direction="row" style={{ order: -2 }}>{pickers}</Stack>
			<div data-phases-spot="" style={{ order: -1, flex: "1 1 0", minWidth: 0 }} />
			<BuiltIn {...rest} BuiltIn={BuiltIn} pickers={null} />
		</>
	);
}

/** Our `agent` tool's run, opening its conversation in Roam's own subagent tab. */
function RanAgent({ call }: { readonly call: ItemCall }) {
	const { t } = useMessages(messages);
	const show = useOpenConversation();
	const run = call.details as { agent?: string; conversation?: ConversationKey; usage?: string } | undefined;
	if (!run?.agent) return null;
	const { conversation } = run;
	return (
		<FileCard.Root>
			<FileCard.Icon><SmartToyIcon /></FileCard.Icon>
			<FileCard.Title>{run.agent}</FileCard.Title>
			<FileCard.Description data-agent-usage="">{run.usage}</FileCard.Description>
			{show && conversation ? <FileCard.Actions><Button data-open-agent hierarchy="tertiary" onClick={() => show(conversation)}>{t("open")}</Button></FileCard.Actions> : null}
		</FileCard.Root>
	);
}

/** A link to an Introspection page, which opens in the person's own browser. */
const PageLink = ({ url, children, quiet }: { readonly url: string; readonly children: ReactNode; readonly quiet?: boolean }) => (
	<ButtonLink hierarchy={quiet ? "tertiary" : "primary"} href={url} rel="noreferrer" target="_blank">{children}</ButtonLink>
);

/** The page an agent shared without waiting. */
function SharedPage({ call }: { readonly call: ItemCall }) {
	const { t } = useMessages(messages);
	const page = call.details as { action?: string; reason?: string; url?: string } | undefined;
	if (!page?.url) return null;
	return (
		<FileCard.Root>
			<FileCard.Title>{page.action}</FileCard.Title>
			<FileCard.Description>{page.reason}</FileCard.Description>
			<FileCard.Actions><PageLink quiet url={page.url}>{t("open")}</PageLink></FileCard.Actions>
		</FileCard.Root>
	);
}

function OpenForm({ input, canAnswer, pending, answer, decline }: RequestFormProps<Static<typeof OpenPage.input>, Static<typeof OpenPage.answer>>) {
	const { t } = useMessages(messages);
	if (!canAnswer) return null;
	return (
		<Stack align="stretch" data-open-form="" gap="medium">
			<Text>{t(input.url ? "returns" : "findIt")}</Text>
			<Stack direction="row" gap="small">
				{input.url ? <PageLink url={input.url}>{input.action}</PageLink> : null}
				<Button hierarchy={input.url ? "secondary" : "primary"} pending={pending} onClick={() => void answer({})}>{t("done")}</Button>
				<Button disabled={pending} hierarchy="tertiary" onClick={() => void decline()}>{t("notNow")}</Button>
			</Stack>
		</Stack>
	);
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
						<Stack align="stretch" gap="xxSmall">
							{input.questions.length === 1 ? null : <Strong>{q.header}</Strong>}
							<Markdown breaks components={QUESTION} text={q.question} />
						</Stack>
						{q.multiSelect ? (
							<Stack align="stretch" aria-label={q.header} gap="medium" role="group">
								{options}
							</Stack>
						) : (
							<Radio.Group aria-label={q.header} disabled={pending} onValueChange={(label) => toggle(q, String(label))} value={picked[0] ?? ""}>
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

type FilesSpot = { readonly machine: MachineId; readonly path: string };

/** What our `show_artifact` recorded: where the file is, and its name in the conversation's folder. */
function shownFile(details: unknown): { spot: FilesSpot; name: string } | undefined {
	const it = details as { machine?: FilesSpot["machine"]; path?: string; name?: string } | undefined;
	return it?.machine && it.path && it.name ? { spot: { machine: it.machine, path: it.path }, name: it.name } : undefined;
}

function ShownFile({ call }: { readonly call: ItemCall }) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const shown = shownFile(call.details);
	if (shown === undefined) return null;
	const open = () => side?.open(FilePane, shown.spot);
	return (
		<FileCard.Root>
			<FileCard.Icon><DescriptionIcon /></FileCard.Icon>
			<FileCard.Title>{shown.name}</FileCard.Title>
			{side ? <FileCard.Actions><Button data-open-artifact hierarchy="tertiary" onClick={open}>{t("open")}</Button></FileCard.Actions> : null}
		</FileCard.Root>
	);
}

type ReviewProps = RequestFormProps<Static<typeof ReviewArtifacts.input>, Static<typeof ReviewArtifacts.answer>>;

const DECISIONS = [["approved", "approve"], ["changes_requested", "change"]] as const;
const TAB_MARK = { approved: " ✓", changes_requested: " ✎", not_reviewed: "" };

/** A tab per file with its Markdown and decision, and one submit, as the CLI's review. */
function ReviewForm({ input, draft, setDraft, canAnswer, pending, answer, decline }: ReviewProps) {
	const { t } = useMessages(messages);
	const [tab, setTab] = useState(0);
	const [checked, setChecked] = useState(false);
	if (!canAnswer) return null;
	const reviews: readonly ArtifactReview[] =
		draft?.reviews ?? input.items.map(({ path }, index) => ({ path, decision: "not_reviewed", opened: index === 0 }));
	const change = (at: number, next: Partial<ArtifactReview>) => setDraft({ reviews: reviews.map((it, i) => (i === at ? { ...it, ...next } : it)) });
	const show = (at: number) => {
		setTab(at);
		change(at, { opened: true });
	};
	const unsaid = (it: ArtifactReview) => it.decision === "changes_requested" && !it.comment?.trim();
	const submit = () => {
		const at = reviews.findIndex(unsaid);
		if (at < 0) return void answer({ reviews: [...reviews] });
		setChecked(true);
		show(at);
	};
	return (
		<Form onFormSubmit={submit}>
			<Stack align="stretch" gap="large">
				<Tabs.Root onValueChange={(value) => show(Number(value))} value={tab}>
					<Tabs.List aria-label={input.title}>
						{input.items.map((item, index) => (
							<Tabs.Tab key={index} data-review-tab={index} value={index}>
								{`${tabName(item.label, item.path, index)}${TAB_MARK[reviews[index]!.decision]}`}
							</Tabs.Tab>
						))}
						<Tabs.Indicator />
					</Tabs.List>
					{input.items.map((item, index) => {
						const now = reviews[index]!;
						const wrong = checked && unsaid(now);
						return (
							<Tabs.Panel key={index} value={index}>
								<Stack align="stretch" gap="medium">
									<Stack align="stretch" gap="xxSmall">
										<Strong>{item.label}</Strong>
										<Text>{item.path}</Text>
									</Stack>
									<ScrollArea.Root>
										<ScrollArea.Viewport aria-label={item.path} data-review-file fade style={{ maxHeight: "45vh" }}>
											<ScrollArea.Content>
												<Markdown components={imageLinks} text={item.content} />
											</ScrollArea.Content>
										</ScrollArea.Viewport>
										<ScrollArea.Scrollbar><ScrollArea.Thumb /></ScrollArea.Scrollbar>
									</ScrollArea.Root>
									{item.truncated ? (
										<Notice.Root live={false}><Notice.Icon /><Notice.Title>{t("tooLong")}</Notice.Title></Notice.Root>
									) : null}
									<Radio.Group aria-label={item.label} disabled={pending} onValueChange={(decision) => change(index, { decision: decision as ArtifactReview["decision"] })} value={now.decision}>
										<Stack direction="row" gap="large">
											{DECISIONS.map(([decision, label]) => (
												<SelectionControlAndLabel
													key={decision}
													data-decision={decision}
													control={<Radio.Root disabled={item.truncated && decision === "approved"} value={decision}><Radio.Indicator /></Radio.Root>}
												>
													{t(label)}
												</SelectionControlAndLabel>
											))}
										</Stack>
									</Radio.Group>
									<Field.Root invalid={wrong}>
										<TextArea
											aria-label={t(now.decision === "changes_requested" ? "whatChange" : "comment")}
											data-review-comment
											disabled={pending}
											placeholder={t(now.decision === "changes_requested" ? "whatChange" : "comment")}
											rows={1}
											value={now.comment ?? ""}
											onValueChange={(comment) => change(index, { comment })}
										/>
										<Field.Error match={wrong}>{t("needsComment")}</Field.Error>
									</Field.Root>
								</Stack>
							</Tabs.Panel>
						);
					})}
				</Tabs.Root>
				<Stack direction="row" gap="small">
					<Button data-submit-review pending={pending} type="submit">{t("submit")}</Button>
					<Button disabled={pending} hierarchy="tertiary" onClick={() => void decline()}>{t("skip")}</Button>
				</Stack>
			</Stack>
		</Form>
	);
}
