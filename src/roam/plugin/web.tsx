import { imageLinks, Markdown, type MarkdownComponents, type MarkdownHeadingProps, type MarkdownParagraphProps } from "@earendil-works/elanor-markdown/react";
import { Button, ButtonLink, Checkbox, Field, FileCard, Form, Heading, Input, Notice, Radio, ScrollArea, SelectionControlAndLabel, Stack, Strong, Tabs, Text, TextArea } from "@earendil-works/elanor-react";
import { defineFacet, idOf, type SessionId, type Static, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { CheckIcon, DescriptionIcon, EditIcon, ErrorLine, navigate, pageHold, RowHeading, RowList, RowNote, SmartToyIcon, requestForm, type RequestFormProps, thingPage, type ThingSettingsProps, useAction, useHeld, useMessages, usePageSlot, useRegistry, useThing, useThings, ValueRow, plugin } from "@earendil-works/pi-roam/v1/web";
import { HostKeepsSignIn } from "@earendil-works/pi-roam/v1/web/chrome";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { type ComposerButtonProps, composerPart, type ItemCall, toolCard, useOpenConversation, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ArtifactReview, tabName } from "../../../dist/review.js";
import { createPortal } from "react-dom";
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { About, AskQuestions, OpenPage, RecipeAbout, RecipeKind, RecipeLaunch, RecipePrompts, RecipeStep, ReviewArtifacts, type StepValue } from "./contract.ts";
import { messages } from "./messages.ts";
import { recipesPlugin } from "./plugin.ts";

type Props = RequestFormProps<Static<typeof AskQuestions.input>, Static<typeof AskQuestions.answer>>;

export default defineFacet((_host, self) => {
	thingPage(self, RecipeKind, { title: messages.message("kindTitle"), icon: IntrospectionMark, views: [], configuration: true, settings: { component: RecipeSettings, read: ["folder"] } });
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
	composerPart(self, { slot: "footer", part: recipesPlugin.id("phases"), component: PhasesPart });
	composerPart(self, { slot: "below", part: recipesPlugin.id("prompts"), component: PromptsPart });
	pageHold(self, LaunchHold);
	self.contribute(Translations, messages.translations);
});

/** Takes the Mac app to the project the CLI just opened. A browser is given its address. */
function LaunchHold() {
	return useRegistry(HostKeepsSignIn) === true ? <Launched /> : null;
}

function Launched() {
	const hold = useHeld(RecipeLaunch, {}, ["asked"]);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const asked = held?.data.asked ?? null;
	const { overlap } = useAction(held);
	useEffect(() => {
		if (held === undefined || asked === null) return;
		void overlap(async (ctx) => {
			const page = await held.plain.take({}, ctx);
			if (page !== null) navigate(page);
		});
	}, [asked]);
	return null;
}

/** The Recipe's own prompts under a new conversation's message box; one picked goes into the box, to edit or send. */
function PromptsPart(props: ComposerButtonProps) {
	return props.where.session === undefined ? <Prompts {...props} workspace={props.where.workspace} /> : null;
}

function Prompts({ workspace, insert, focus }: ComposerButtonProps & { readonly workspace: WorkspaceId }) {
	const listed = useThings(workspace, { kind: RecipeKind });
	// The nearest comes last.
	const row = listed.kind === "ready" ? listed.rows.at(-1) : undefined;
	const recipe = useThing(RecipeKind, workspace, row && idOf(RecipeKind, row), ["folder"]);
	const hold = useHeld(RecipePrompts, recipe.kind === "ready" ? { recipe: recipe.held.data.folder } : undefined, ["prompts"]);
	if (hold.kind !== "ready") return null;
	return hold.held.data.prompts.map(({ name, title, text }) => (
		<Button key={name} data-recipe-prompt={name} hierarchy="secondary" onClick={() => { insert(text); focus(); }}>{title}</Button>
	));
}

/** What the Recipe brings, then where it is. */
function RecipeSettings(props: ThingSettingsProps<typeof RecipeKind, readonly ["folder"]>) {
	const { t } = useMessages(messages);
	const { folder } = props.held.data;
	const hold = useHeld(RecipeAbout, folder === "" ? undefined : { recipe: folder }, ["about"]);
	const about = hold.kind === "ready" ? hold.held.data.about : undefined;
	return (
		<>
			{about === undefined ? null : "error" in about ? <Notice.Root live={false} data-recipe-error=""><Notice.Icon /><Notice.Title>{t("notLoaded")}</Notice.Title></Notice.Root> : <WhatItBrings about={about} />}
			{about !== undefined && "error" in about ? <RowNote>{about.error}</RowNote> : null}
			<RowHeading>{t("source")}</RowHeading>
			<FolderSetting {...props} />
		</>
	);
}

function WhatItBrings({ about }: { readonly about: Static<typeof About> }) {
	const { t } = useMessages(messages);
	const words = (title: string, names: readonly string[]) =>
		names.length === 0 ? null : (
			<>
				<RowHeading>{title}</RowHeading>
				<RowNote>{names.join(" · ")}</RowNote>
			</>
		);
	return (
		<div data-recipe-about={about.agent}>
			{about.unchecked.length === 0 ? null : (
				<>
					<Notice.Root live={false} semantic="warning" data-recipe-unchecked=""><Notice.Icon /><Notice.Title>{t("unchecked")}</Notice.Title></Notice.Root>
					<RowNote>{`${t("uncheckedNote")} ${about.unchecked.join(", ")}`}</RowNote>
				</>
			)}
			<RowHeading>{t("agent")}</RowHeading>
			<RowList><ValueRow label={about.agent} description={about.description === "" ? undefined : about.description} /></RowList>
			<Listed title={t("subagents")} rows={about.subagents} />
			<Listed title={t("cannotRun")} rows={about.skipped.map((name) => ({ name }))} />
			<Listed title={t("prompts")} rows={about.prompts.map((name) => ({ name }))} />
			{words(t("tools"), about.tools)}
			{words(t("servers"), about.servers)}
			{about.skills.length > LISTED ? <Skills skills={about.skills} /> : <Listed title={t("skills")} rows={about.skills} />}
		</div>
	);
}

type Row = { readonly name: string; readonly description?: string };

const rowOf = ({ name, description }: Row) => <ValueRow key={name} label={name} description={description} />;

/** The most rows a list shows in full. */
const LISTED = 10;

/** Each of `rows`, or the first `LISTED` and a row that shows the rest. */
function Listed({ title, rows }: { readonly title: string; readonly rows: readonly Row[] }) {
	const { t } = useMessages(messages);
	const [all, setAll] = useState(false);
	if (rows.length === 0) return null;
	const cut = !all && rows.length > LISTED;
	return (
		<>
			<RowHeading>{`${title} (${rows.length})`}</RowHeading>
			<RowList>
				{(cut ? rows.slice(0, LISTED) : rows).map(rowOf)}
				{cut ? <ValueRow label={t("showAll")} value={rows.length} onChoose={() => setAll(true)} /> : null}
			</RowList>
		</>
	);
}

/** A long list of skills: one row for those that share a first word (`build-draft`, `build-review`), which opens to show each. */
function Skills({ skills }: { readonly skills: Static<typeof About>["skills"] }) {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState<string>();
	const groups = Map.groupBy(skills, ({ name }) => name.split("-")[0]!);
	return (
		<>
			<RowHeading>{`${t("skills")} (${skills.length})`}</RowHeading>
			<RowList>
				{[...groups].flatMap(([phase, of]) => {
					const each = of.map(rowOf);
					if (of.length === 1) return each;
					const steps = of.map(({ name }) => name.slice(phase.length + 1) || name).join(" · ");
					const row = <ValueRow key={phase} label={phase} description={steps} value={of.length} onChoose={() => setOpen(open === phase ? undefined : phase)} />;
					return open === phase ? [row, ...each] : [row];
				})}
			</RowList>
		</>
	);
}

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

/** Introspection's mark: the package's `icon.svg`, drawn here so it takes the text's colour. */
function IntrospectionMark() {
	return (
		<svg aria-hidden="true" data-introspection-mark="" fill="none" height="1em" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="1em">
			<rect x="3" y="3" width="18" height="18" rx="2" />
			<rect x="8" y="8" width="8" height="8" rx="1" />
		</svg>
	);
}

/** The agent's own brand as written, or Introspection's with its mark drawn: a terminal has only a character for it. */
function Brand({ name }: { readonly name: string }) {
	const own = name.replace(/^⧈ /, "");
	return (
		<span style={{ color: "var(--semantic-color-text-secondary)" }}>
			{own === name ? null : <span style={{ marginInlineEnd: "0.35em", verticalAlign: "-0.125em", display: "inline-block", lineHeight: 0 }}><IntrospectionMark /></span>}
			{own}
		</span>
	);
}

const MARK = { done: "✓", current: "▸", todo: "◦" };

/**
 * The phases at the start of the row above the message box, where Roam shows subagents and Share: it has room, and adds
 * no height. Roam has no slot there, so a part in the footer draws into it, and shows nothing if the row is not found.
 */
function PhasesPart({ where }: ComposerButtonProps) {
	const mark = useRef<HTMLSpanElement>(null);
	const [row, setRow] = useState<Element | null>(null);
	useEffect(() => {
		const composer = mark.current?.closest("[data-composer]");
		const dock = composer?.parentElement;
		if (!composer || !dock) return;
		const find = () => setRow(composer.previousElementSibling);
		find();
		// Roam draws the row once the session has loaded, which may be later.
		const changes = new MutationObserver(find);
		changes.observe(dock, { childList: true });
		return () => changes.disconnect();
	}, []);
	if (where?.session === undefined) return null;
	return (
		<>
			<span ref={mark} hidden />
			{row && createPortal(<Phases session={where.session} />, row)}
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
		// Roam hides the row unless it holds this mark or Share. It stands over the conversation, so it is filled.
		<ScrollArea.Root data-subagents-bar="" style={{ order: -1, flex: "1 1 8rem", minWidth: 0, background: "var(--semantic-color-background-canvas)" }}>
			<ScrollArea.Viewport ref={view} aria-label={step.phase ?? step.brand} data-recipe-step fade>
				<ScrollArea.Content style={{ padding: 0 }}>
					<Text style={{ font: "var(--semantic-typography-ui-secondary)", whiteSpace: "nowrap" }}>
						<Brand name={step.brand} />
						{step.phase ? ` ${step.phase}` : null}
						{step.steps.map((s) => <span key={s.name} data-current={s.state === "current" ? "" : undefined}>{` ${MARK[s.state]} ${s.name}`}</span>)}
					</Text>
				</ScrollArea.Content>
			</ScrollArea.Viewport>
		</ScrollArea.Root>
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
	const page = call.details as { action?: string; url?: string } | undefined;
	if (!page?.url) return null;
	return (
		<FileCard.Root>
			<FileCard.Title>{page.action}</FileCard.Title>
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

const EDGE = "var(--semantic-dimension-border-width-default) solid var(--semantic-color-border-secondary)";

/** Roam's tab in an outline instead of its underline; the one in use covers the line below, open to what it shows. */
const outlined = (shown: boolean): CSSProperties => ({
	background: `var(--semantic-color-background-${shown ? "canvas" : "surface"})`,
	border: EDGE,
	borderBlockEndColor: shown ? "transparent" : undefined,
	borderRadius: "var(--semantic-dimension-radius-small) var(--semantic-dimension-radius-small) 0 0",
	color: shown ? undefined : "var(--semantic-color-text-secondary)",
	marginBlockEnd: "calc(-1 * var(--semantic-dimension-border-width-default))",
	marginInline: 0,
	paddingBlock: "var(--semantic-dimension-space-padding-x-small)",
	paddingInline: "var(--semantic-dimension-space-padding-large)",
});

/** What a tab shows, framed as Roam frames the card around it; the line under the tabs is its top edge. */
const TABBED: CSSProperties = {
	border: EDGE,
	borderBlockStart: 0,
	borderRadius: "0 0 var(--semantic-dimension-radius-small) var(--semantic-dimension-radius-small)",
	padding: "0 var(--semantic-dimension-space-padding-large) var(--semantic-dimension-space-padding-large)",
};

const TABS: CSSProperties = { flexWrap: "wrap", gap: "var(--semantic-dimension-space-gap-x-small)" };

const web = plugin("introspection.recipes");
type Drafted = { readonly tab: number; readonly answers: { readonly [header: string]: readonly string[] }; readonly typed: { readonly [header: string]: string } };
/** Each question form so far, by request: Roam drops a form's own `draft` when the person leaves the conversation. */
const QuestionsDraft = web.pageSlot<Drafted>("questions-draft", { initial: { tab: 0, answers: {}, typed: {} } });

/** Whatever a question's Markdown holds, in the quieter colour. */
const QUIET = { "--semantic-color-text-primary": "var(--semantic-color-text-secondary)", color: "var(--semantic-color-text-secondary)" } as CSSProperties;

/** An answered card, as Introspection's own chat shows one: each thing asked, with the person's answer under it. */
function Answered({ rows }: { rows: readonly (readonly [asked: ReactNode, answer: string])[] }) {
	return (
		<Stack align="stretch" data-answered="" gap="medium">
			{rows.map(([asked, answer], index) => (
				<Stack key={index} align="stretch" gap="xxSmall">
					<div style={QUIET}><Text render={<div />} style={QUIET}>{asked}</Text></div>
					<Text>{answer}</Text>
				</Stack>
			))}
		</Stack>
	);
}

/** One question at a time, as the CLI asks them: a pick goes on to the next, and a tab goes back to one. */
function QuestionsForm({ request, input, mine, canAnswer, pending, answer, decline }: Props) {
	const { t } = useMessages(messages);
	const [{ tab, answers, typed }, setDraft] = usePageSlot(QuestionsDraft, request);
	const setTab = (tab: number) => setDraft((now) => ({ ...now, tab }));
	// Arrow keys pick as they move through the options, so only a press goes on.
	const keys = useRef(false);
	const { questions } = input;
	if (!canAnswer) {
		return mine ? (
			<Answered rows={questions.map(({ header, question }) => [<Markdown breaks components={QUESTION} text={question} />, mine.answers[header]?.join(", ") || t("skipped")])} />
		) : null;
	}
	const last = tab === questions.length - 1;
	const pick = (q: (typeof questions)[number], label: string) => {
		const had = answers[q.header] ?? [];
		const next = q.multiSelect ? (had.includes(label) ? had.filter((l) => l !== label) : [...had, label]) : [label];
		setDraft((now) => ({
			tab: q.multiSelect || last || keys.current ? now.tab : tab + 1,
			answers: { ...now.answers, [q.header]: next },
			typed: q.multiSelect ? now.typed : { ...now.typed, [q.header]: "" },
		}));
	};
	const type = (q: (typeof questions)[number], said: string) =>
		setDraft((now) => ({
			...now,
			answers: q.multiSelect || !said.trim() ? now.answers : { ...now.answers, [q.header]: [] },
			typed: { ...now.typed, [q.header]: said },
		}));
	const given = ({ header }: (typeof questions)[number]) => [...(answers[header] ?? []), typed[header]?.trim() ?? ""].filter(Boolean);
	const send = () => answer({ answers: Object.fromEntries(questions.map((q) => [q.header, given(q)])) });
	return (
		<Form onFormSubmit={() => (last ? void send() : setTab(tab + 1))}>
			<Tabs.Root onValueChange={(value) => setTab(Number(value))} value={tab}>
				{questions.length === 1 ? null : (
					<Tabs.List aria-label={t("requestTitle")} style={TABS}>
						{questions.map((q, index) => (
							<Tabs.Tab key={q.header} data-question-tab={index} style={outlined(tab === index)} value={index}>
								<Stack align="center" direction="row" gap="xxSmall">
									{q.header}
									{given(q).length ? <CheckIcon /> : null}
								</Stack>
							</Tabs.Tab>
						))}
					</Tabs.List>
				)}
				<Stack align="stretch" gap="large" style={questions.length === 1 ? undefined : TABBED}>
					{questions.map((q, index) => {
						const picked = answers[q.header] ?? [];
						const options = q.options.map((o) => (
							<SelectionControlAndLabel
								key={o.label}
								data-option={o.label}
								control={
									q.multiSelect ? (
										<Checkbox.Root checked={picked.includes(o.label)} disabled={pending} onCheckedChange={() => pick(q, o.label)}>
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
							<Tabs.Panel key={q.header} value={index}>
								<Stack align="stretch" gap="medium" onKeyDownCapture={() => (keys.current = true)} onPointerDownCapture={() => (keys.current = false)}>
									<Markdown breaks components={QUESTION} text={q.question} />
									{q.multiSelect ? (
										<Stack align="stretch" aria-label={q.header} gap="medium" role="group">
											{options}
										</Stack>
									) : (
										<Radio.Group aria-label={q.header} disabled={pending} onValueChange={(label) => pick(q, String(label))} value={picked[0] ?? ""}>
											<Stack align="stretch" gap="medium">
												{options}
											</Stack>
										</Radio.Group>
									)}
									<Field.Root>
										<TextArea aria-label={t("reply")} data-typed-answer disabled={pending} placeholder={t("reply")} rows={1} value={typed[q.header] ?? ""} onValueChange={(said) => type(q, said)} />
									</Field.Root>
								</Stack>
							</Tabs.Panel>
						);
					})}
					<Stack direction="row" gap="small">
						<Button key={last ? "send" : "next"} data-send-answers={last ? "" : undefined} data-next-question={last ? undefined : ""} pending={pending} type="submit">{t(last ? "send" : "next")}</Button>
						<Button disabled={pending} hierarchy="tertiary" onClick={() => void decline()} style={{ marginInlineStart: "auto" }}>{t("skip")}</Button>
					</Stack>
				</Stack>
			</Tabs.Root>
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

type Decision = Exclude<ArtifactReview["decision"], "not_reviewed">;

const DECIDED = {
	approved: { icon: <CheckIcon />, text: "approved" },
	changes_requested: { icon: <EditIcon />, text: "changesRequested" },
	not_reviewed: { icon: null, text: "notReviewed" },
} as const;

/** The file in the chat's own type and sizes, as Roam draws an answer; its Markdown otherwise takes a document's. */
const CHAT_TYPE = {
	"--semantic-typography-prose-primary-font-family": "var(--semantic-typography-ui-primary-font-family)",
	"--semantic-typography-prose-secondary-font-family": "var(--semantic-typography-ui-secondary-font-family)",
	background: "var(--semantic-color-background-fill-secondary)",
	borderRadius: "var(--semantic-dimension-radius-small)",
} as CSSProperties;

const FILE: Partial<MarkdownComponents> = {
	...imageLinks,
	heading: ({ depth, children }: MarkdownHeadingProps) => <Heading level={depth === 1 ? 3 : 4} size={depth === 1 ? 4 : depth === 2 ? 5 : 6}>{children}</Heading>,
};

type Writing = { decision: Decision; comment: string; checked?: boolean };
type Reviewed = { readonly tab: number; readonly reviews?: Static<typeof ReviewArtifacts.answer>["reviews"]; readonly written?: { readonly [tab: number]: Writing | undefined } };
const ReviewDraft = web.pageSlot<Reviewed>("review-draft", { initial: { tab: 0 } });

/** The CLI's review: a tab per file, where a decision goes on to the next file without one, then a summary to submit. */
function ReviewForm({ request, input, mine, canAnswer, pending, answer, decline }: ReviewProps) {
	const { t } = useMessages(messages);
	const [{ tab, written, ...draft }, setDraft] = usePageSlot(ReviewDraft, request);
	const writing = written?.[tab];
	const setWriting = (writing: Writing | undefined) => setDraft((now) => ({ ...now, written: { ...now.written, [tab]: writing } }));
	const { items } = input;
	if (!canAnswer) {
		return mine ? (
			<Answered
				rows={items.map(({ label }, index) => {
					const { decision, comment } = mine.reviews[index] ?? { decision: "not_reviewed" };
					const said = decision === "approved" && comment ? "approvedWith" : decision === "not_reviewed" ? "unreviewed" : DECIDED[decision].text;
					return [label, comment ? `${t(said)}: ${comment}` : t(said)];
				})}
			/>
		) : null;
	}
	const reviews: readonly ArtifactReview[] =
		draft.reviews ?? items.map(({ path }, index) => ({ path, decision: "not_reviewed", opened: index === 0 }));
	const show = (at: number, now = reviews, kept = written) => setDraft({ tab: at, written: kept, reviews: now.map((it, i) => (i === at ? { ...it, opened: true } : it)) });
	const submit = (now: readonly ArtifactReview[]) => void answer({ reviews: [...now] });
	/** With what was written on a file and not saved yet, which the summary shows and submits too. */
	const given = reviews.map((it, i) => {
		const comment = written?.[i]?.comment.trim();
		return comment ? { ...it, decision: written![i]!.decision, comment } : it;
	});
	const decide = (decision: Decision, comment?: string) => {
		const now = reviews.map((it, i) => (i === tab ? { path: it.path, opened: true, decision, ...(comment ? { comment } : {}) } : it));
		if (items.length === 1) return submit(now);
		const next = items.map((_, i) => (tab + 1 + i) % items.length).find((at) => now[at]!.decision === "not_reviewed");
		show(next ?? items.length, now, { ...written, [tab]: undefined });
	};
	const item = items[tab];
	const at = reviews[tab];
	const left = given.filter((it, i) => it.decision === "not_reviewed" && !items[i]!.truncated).length;
	const comment = writing?.comment.trim();
	const wrong = writing?.checked === true && !comment;
	const save = () => {
		if (!writing) return;
		if (!comment && writing.decision === "changes_requested") return setWriting({ ...writing, checked: true });
		decide(writing.decision, comment);
	};
	const skip = <Button disabled={pending} hierarchy="tertiary" onClick={() => void decline()} style={{ marginInlineStart: "auto" }}>{t("skip")}</Button>;
	/** The buttons stay in place from file to file, so a double click must not decide two. */
	const choice = (name: string, label: "approve" | "approveWith" | "change", chosen: boolean, press: () => void) => (
		<Button
			data-decision={name}
			disabled={pending || (item?.truncated === true && label !== "change")}
			hierarchy={chosen || (label === "approve" && at?.decision === "not_reviewed") ? "primary" : "secondary"}
			iconStart={chosen ? <CheckIcon /> : undefined}
			onClick={(event) => event.detail < 2 && press()}
		>
			{t(label)}
		</Button>
	);
	const write = (decision: Decision) => setWriting({ decision, comment: at?.comment ?? "" });
	return (
		<Form onFormSubmit={save}>
			<Stack align="stretch" gap="large">
				<Tabs.Root onValueChange={(value) => show(Number(value))} value={tab}>
					{items.length === 1 ? null : (
						<Tabs.List aria-label={input.title} style={TABS}>
							{items.map((it, index) => (
								<Tabs.Tab key={index} data-review-tab={index} style={outlined(tab === index)} value={index}>
									<Stack align="center" direction="row" gap="xxSmall">
										{tabName(it.label, it.path, index)}
										{DECIDED[reviews[index]!.decision].icon}
									</Stack>
								</Tabs.Tab>
							))}
							<Tabs.Tab data-review-tab="summary" style={outlined(item === undefined)} value={items.length}>{t("summary")}</Tabs.Tab>
						</Tabs.List>
					)}
					<Stack align="stretch" gap="large" style={items.length === 1 ? undefined : TABBED}>
						{items.map((it, index) => (
							<Tabs.Panel key={index} value={index}>
								<Stack align="stretch" gap="small">
									<Text style={{ color: "var(--semantic-color-text-secondary)" }}>{it.path}</Text>
									<ScrollArea.Root style={CHAT_TYPE}>
										<ScrollArea.Viewport aria-label={it.path} data-review-file fade style={{ maxHeight: "45vh" }}>
											<ScrollArea.Content>
												<Markdown components={FILE} text={it.content} />
											</ScrollArea.Content>
										</ScrollArea.Viewport>
										<ScrollArea.Scrollbar><ScrollArea.Thumb /></ScrollArea.Scrollbar>
									</ScrollArea.Root>
									{it.truncated ? (
										<Notice.Root live={false}><Notice.Icon /><Notice.Title>{t("tooLong")}</Notice.Title></Notice.Root>
									) : null}
								</Stack>
							</Tabs.Panel>
						))}
						<Tabs.Panel value={items.length}>
							<Stack align="stretch" data-review-summary="" gap="medium">
								{items.map((it, index) => {
									const { decision, comment: said } = given[index]!;
									return (
										<Stack key={index} align="stretch" gap="xxSmall">
											<Stack direction="row" gap="medium" style={{ justifyContent: "space-between" }}>
												<Strong>{it.label}</Strong>
												<Stack align="center" direction="row" gap="xxSmall">{DECIDED[decision].icon}<Text>{t(DECIDED[decision].text)}</Text></Stack>
											</Stack>
											{said ? <Text style={{ color: "var(--semantic-color-text-secondary)" }}>{said}</Text> : null}
										</Stack>
									);
								})}
							</Stack>
						</Tabs.Panel>
						{item === undefined ? (
							<Stack direction="row" gap="small">
								<Button data-submit-review pending={pending} onClick={() => submit(given)}>{t("submit")}</Button>
								{left === 0 ? null : (
									<Button
										data-approve-rest
										disabled={pending}
										hierarchy="secondary"
										onClick={() => submit(given.map((it, i) => (it.decision === "not_reviewed" && !items[i]!.truncated ? { ...it, decision: "approved" } : it)))}
									>
										{t("approveRest")}
									</Button>
								)}
								{skip}
							</Stack>
						) : writing ? (
							<Stack align="stretch" gap="small">
								<Field.Root invalid={wrong}>
									<TextArea
										aria-label={t(writing.decision === "approved" ? "comment" : "whatChange")}
										autoFocus
										data-review-comment
										disabled={pending}
										placeholder={t(writing.decision === "approved" ? "comment" : "whatChange")}
										rows={2}
										value={writing.comment}
										onValueChange={(value) => setWriting({ ...writing, comment: value })}
									/>
									<Field.Error match={wrong}>{t("needsComment")}</Field.Error>
								</Field.Root>
								<Stack direction="row" gap="small">
									<Button data-save-decision pending={pending} type="submit">{t(writing.decision === "approved" ? "approve" : "change")}</Button>
									<Button disabled={pending} hierarchy="tertiary" onClick={() => setWriting(undefined)}>{t("back")}</Button>
								</Stack>
							</Stack>
						) : (
							<Stack align="stretch" gap="small">
								{at?.comment ? <Text>{at.comment}</Text> : null}
								<Stack direction="row" gap="small" style={{ flexWrap: "wrap" }}>
									{choice("approved", "approve", at?.decision === "approved" && !at.comment, () => decide("approved"))}
									{choice("approved_with", "approveWith", at?.decision === "approved" && !!at.comment, () => write("approved"))}
									{choice("changes_requested", "change", at?.decision === "changes_requested", () => write("changes_requested"))}
									{skip}
								</Stack>
							</Stack>
						)}
					</Stack>
				</Tabs.Root>
			</Stack>
		</Form>
	);
}
