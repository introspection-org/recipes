/**
 * The terminal view for several `ask_user_question` questions at once: a tab
 * per question, each with its numbered options and a row to type an answer,
 * and a Submit tab listing every answer. The owner can move between tabs and
 * change an answer before submitting. The tab strip is the review tool's
 * (`tabWindow` from `./review.ts`); a single question keeps `showChoiceTui`.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

import {
  DIALOG_PANEL_HINT,
  PASTE_END,
  PASTE_START,
  artifactPanelControl,
  panelScrollFor,
  printable,
  withoutLastCharacter,
  type ChoiceTuiResult,
} from "./interaction-tui.js";
import { tabWindow } from "./review.js";

export interface TabbedQuestion {
  question: string;
  header: string;
  options: readonly { label: string; description?: string }[];
  multiple: boolean;
}

interface TabState {
  selected: Set<number>;
  typed: string;
  row: number;
}

/**
 * Ask every question in one view. Resolves with one result per question, in
 * order (an unanswered question has nothing selected or typed), or null when
 * the owner dismisses the view.
 */
export function showQuestionTabsTui(
  questions: readonly TabbedQuestion[],
  ui: ExtensionUIContext,
  signal: AbortSignal | undefined,
  typedLabel: string,
): Promise<ChoiceTuiResult[] | null> {
  return ui.custom<ChoiceTuiResult[] | null>(
    (tui, theme, _keybindings, done) => {
      const states: TabState[] = questions.map(() => ({
        selected: new Set<number>(),
        typed: "",
        row: 0,
      }));
      const submitTab = questions.length;
      let active = 0;
      // On the Submit tab: a row per question, then Submit.
      let reviewRow = submitTab;
      let pasting = false;
      let settled = false;

      const panel = artifactPanelControl();
      panel?.setDialogHint(DIALOG_PANEL_HINT);
      const finish = (result: ChoiceTuiResult[] | null) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", cancel);
        panel?.setDialogHint(undefined);
        done(result);
      };
      const cancel = () => finish(null);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) queueMicrotask(cancel);

      const refresh = () => tui.requestRender();
      const answered = (index: number) => {
        const state = states[index]!;
        return state.selected.size > 0 || state.typed.trim() !== "";
      };
      const results = (): ChoiceTuiResult[] =>
        states.map((state) => {
          const text = state.typed.trim();
          return text
            ? { selected: [...state.selected], typed: text }
            : { selected: [...state.selected] };
        });
      const go = (index: number) => {
        active = Math.min(submitTab, Math.max(0, index));
        reviewRow = submitTab;
        refresh();
      };
      const next = () => {
        for (let step = 1; step <= questions.length; step += 1) {
          const index = active + step;
          if (index >= questions.length) break;
          if (!answered(index)) return go(index);
        }
        go(submitTab);
      };
      const answerLabels = (index: number): string[] => {
        const state = states[index]!;
        const labels = questions[index]!.options.filter((_, option) =>
          state.selected.has(option),
        ).map((option) => option.label);
        const text = state.typed.trim();
        if (text && !labels.includes(text)) labels.push(text);
        return labels;
      };

      const renderQuestion = (add: (line?: string) => void, width: number) => {
        const question = questions[active]!;
        const state = states[active]!;
        const { options, multiple } = question;
        const typedIndex = options.length;
        for (const line of wrapTextWithAnsi(question.question, width - 2))
          add(` ${theme.fg("text", theme.bold(line))}`);
        add(
          theme.fg("dim", multiple ? " Select all that apply" : " Choose one"),
        );
        add();
        options.forEach((option, index) => {
          const current = index === state.row;
          const chosen = state.selected.has(index);
          const marker = multiple ? `${chosen ? "[x]" : "[ ]"} ` : "";
          const label = `${marker}${index + 1}. ${option.label}${!multiple && chosen ? " ✓" : ""}`;
          add(
            (current ? theme.fg("accent", " > ") : "   ") +
              theme.fg(current ? "accent" : chosen ? "success" : "text", label),
          );
        });
        const typedActive = state.row === typedIndex;
        const cursor = typedActive ? "█" : "";
        const typedRow = state.typed
          ? theme.fg("accent", `${typedIndex + 1}. ${state.typed}${cursor}`)
          : theme.fg(typedActive ? "accent" : "text", `${typedIndex + 1}. `) +
            theme.fg("dim", typedLabel) +
            theme.fg("accent", cursor);
        add((typedActive ? theme.fg("accent", " > ") : "   ") + typedRow);
        if (multiple) {
          const doneActive = state.row === typedIndex + 1;
          add(
            (doneActive ? theme.fg("accent", " > ") : "   ") +
              theme.fg(
                doneActive ? "accent" : "text",
                `Done (${answerLabels(active).length})`,
              ),
          );
        }
      };

      const renderReview = (add: (line?: string) => void, width: number) => {
        const count = questions.filter((_, index) => answered(index)).length;
        add(
          theme.bold(" Review your answers") +
            theme.fg("dim", `  ${count} of ${questions.length} answered`),
        );
        add();
        questions.forEach((question, index) => {
          const current = index === reviewRow;
          const labels = answerLabels(index);
          const answer = labels.length
            ? theme.fg("success", labels.join(", "))
            : theme.fg("dim", "(no answer)");
          add(
            (current ? theme.fg("accent", " > ") : "   ") +
              theme.fg(current ? "accent" : "text", `${question.header}: `) +
              answer,
          );
          if (current)
            for (const line of wrapTextWithAnsi(question.question, width - 6))
              add(`     ${theme.fg("dim", line)}`);
        });
        add();
        const submitActive = reviewRow === submitTab;
        add(
          (submitActive ? theme.fg("accent", " > ") : "   ") +
            theme.fg(submitActive ? "accent" : "text", "Submit answers"),
        );
      };

      const handleQuestionInput = (data: string) => {
        const question = questions[active]!;
        const state = states[active]!;
        const { options, multiple } = question;
        const typedIndex = options.length;
        const rows = options.length + (multiple ? 2 : 1);
        const toggle = (index: number) => {
          if (state.selected.has(index)) state.selected.delete(index);
          else state.selected.add(index);
          refresh();
        };
        const pick = (index: number) => {
          state.selected = new Set([index]);
          state.typed = "";
          next();
        };
        const type = (text: string) => {
          state.typed += text;
          state.row = typedIndex;
          if (!multiple) state.selected.clear();
          refresh();
        };
        if (matchesKey(data, Key.up)) {
          state.row = (state.row - 1 + rows) % rows;
          refresh();
          return;
        }
        if (matchesKey(data, Key.down)) {
          state.row = (state.row + 1) % rows;
          refresh();
          return;
        }
        if (pasting || data.includes(PASTE_START)) {
          pasting = !data.includes(PASTE_END);
          const text = data
            .replace(PASTE_START, "")
            .replace(PASTE_END, "")
            .replace(/\r\n|\r|\n|\t/g, " ")
            // eslint-disable-next-line no-control-regex
            .replace(/[\x00-\x1f\x7f]/g, "");
          const clean = printable(text);
          if (clean) type(clean);
          return;
        }
        if (matchesKey(data, Key.backspace)) {
          if (state.typed) {
            state.typed = withoutLastCharacter(state.typed);
            state.row = typedIndex;
            refresh();
          }
          return;
        }
        if (matchesKey(data, Key.enter)) {
          if (state.row < options.length) {
            if (multiple) toggle(state.row);
            else pick(state.row);
          } else if (state.row > typedIndex || state.typed.trim()) next();
          return;
        }
        if (!state.typed && data.length === 1 && data >= "1" && data <= "9") {
          const index = Number(data) - 1;
          if (index >= options.length) return;
          if (multiple) toggle(index);
          else pick(index);
          return;
        }
        if (!state.typed && multiple && matchesKey(data, Key.space)) {
          if (state.row < options.length) toggle(state.row);
          return;
        }
        const text = printable(data);
        if (text) type(text);
      };

      const handleReviewInput = (data: string) => {
        const rows = questions.length + 1;
        if (matchesKey(data, Key.up)) {
          reviewRow = (reviewRow - 1 + rows) % rows;
          refresh();
        } else if (matchesKey(data, Key.down)) {
          reviewRow = (reviewRow + 1) % rows;
          refresh();
        } else if (matchesKey(data, Key.enter)) {
          if (reviewRow === submitTab) finish(results());
          else go(reviewRow);
        } else if (/^[1-9]$/.test(data) && Number(data) <= questions.length) {
          go(Number(data) - 1);
        }
      };

      return {
        render(width: number): string[] {
          const lines: string[] = [];
          const add = (line = "") => lines.push(truncateToWidth(line, width));
          add(theme.fg("accent", "─".repeat(Math.max(0, width))));
          const texts = [
            ...questions.map(
              (question, index) =>
                ` ${answered(index) ? "✓" : "○"} ${question.header} `,
            ),
            " ✔ Submit ",
          ];
          const styled = texts.map((text, index) =>
            index === active
              ? theme.inverse(theme.fg("accent", text))
              : index === submitTab
                ? theme.fg("dim", text)
                : theme.fg(answered(index) ? "success" : "text", text),
          );
          // The tabs slide to keep the current one in view; ‹ › mark hidden ones.
          const { start, end } = tabWindow(
            texts.map((text) => visibleWidth(text) + 1),
            active,
            Math.max(10, width - 1),
          );
          add(
            " " +
              (start > 0 ? theme.fg("dim", "‹ ") : "") +
              styled.slice(start, end).join(" ") +
              (end < texts.length ? theme.fg("dim", " ›") : ""),
          );
          add();
          if (active === submitTab) renderReview(add, width);
          else renderQuestion(add, width);
          add();
          const keys =
            active === submitTab
              ? "←→ question · Up/Down move · Enter submit or edit · Esc dismiss"
              : "←→ question · Up/Down move · Enter choose · type to answer · Esc dismiss";
          const scrollHint = artifactPanelControl()
            ? " · Shift+Up/Down scroll the file"
            : "";
          add(theme.fg("dim", ` ${keys}${scrollHint}`));
          add(theme.fg("accent", "─".repeat(Math.max(0, width))));
          return lines;
        },
        invalidate() {},
        handleInput(data: string) {
          const by = panelScrollFor(data);
          const control = artifactPanelControl();
          if (by && control) {
            control.scroll(by);
            return;
          }
          if (!pasting) {
            if (matchesKey(data, Key.right) || matchesKey(data, Key.tab)) {
              go(active + 1);
              return;
            }
            if (
              matchesKey(data, Key.left) ||
              matchesKey(data, Key.shift("tab"))
            ) {
              go(active - 1);
              return;
            }
            if (matchesKey(data, Key.escape)) {
              const state = states[active];
              // A typed answer is cleared first, so Esc never loses the view.
              if (state?.typed) {
                state.typed = "";
                refresh();
              } else finish(null);
              return;
            }
          }
          if (active === submitTab) handleReviewInput(data);
          else handleQuestionInput(data);
        },
        dispose() {
          signal?.removeEventListener("abort", cancel);
        },
      };
    },
  );
}
