/**
 * A host rule for every top-level agent: tell the person what it is doing in
 * short messages. A host shows the person tool calls and collapsed thinking,
 * so a long run that writes nothing else looks silent. Subagents report to
 * the agent that started them, so they don't get it.
 */

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { CurrentDateEvent } from "./clock.js";

/** The prompt section the rule is in. */
const PROGRESS_UPDATES_SECTION = "progress_updates";

/** What a top-level agent is told. */
export const PROGRESS_UPDATES =
  "Keep the person informed while you work: they see your tool calls, not your thinking. Before each step, and when you finish something they'd want to know, write one short plain sentence saying what you found or are about to do. Never make more than a few tool calls in a row without one. Keep each to one sentence: your files and final answer carry the detail.";

/**
 * Add the rule to a `before_agent_start` event's prompt, as `withCurrentDate`
 * adds the date: a prompt section unless a prompt is forced (`forced`, or an
 * earlier handler's), else appended to the forced prompt.
 */
export function withProgressUpdates(
  event: CurrentDateEvent,
  forced?: string,
): { systemPrompt?: string } {
  const options = event.systemPromptOptions;
  if (
    forced === undefined &&
    options.forceSystemPrompt === undefined &&
    options.sections
  ) {
    options.sections[PROGRESS_UPDATES_SECTION] = PROGRESS_UPDATES;
    return {};
  }
  return {
    systemPrompt: `${forced ?? event.systemPrompt}\n\n<${PROGRESS_UPDATES_SECTION}>\n${PROGRESS_UPDATES}\n</${PROGRESS_UPDATES_SECTION}>`,
  };
}

/** The rule for a session's prompt: a root session's only. */
export function progressUpdatesExtensions(
  role: string | undefined,
): ExtensionFactory[] {
  if (role !== "root") return [];
  return [
    (pi) => {
      pi.on("before_agent_start", (event) => withProgressUpdates(event));
    },
  ];
}
