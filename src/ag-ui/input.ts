import {
  contentToText,
  type Message,
  type ResumeEntry,
  type RunAgentInput,
  type ToolMessage,
} from "@ag-ui/core";

/** What one `RunAgentInput` adds to a conversation the agent already holds. */
export interface AgUiTurn {
  /** The user text after the last assistant message; empty when the run carries none. */
  prompt: string;
  /** Tool messages after the last assistant message: results for calls the caller ran itself. */
  toolResults: ToolMessage[];
  /** The caller's answers to interrupts an earlier run ended on. */
  resume: ResumeEntry[];
  /** The messages before the new input: the conversation as the caller holds it. */
  history: Message[];
}

export type ParsedRunAgentInput =
  { ok: true; input: RunAgentInput } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check the fields a run is addressed and read by. The rest of the body is the
 * client's to shape, and an agent reads only what it understands.
 */
export function parseRunAgentInput(value: unknown): ParsedRunAgentInput {
  if (!isRecord(value)) return { ok: false, error: "body must be an object" };
  for (const key of ["threadId", "runId"]) {
    if (typeof value[key] !== "string" || !value[key]) {
      return { ok: false, error: `${key} must be a nonempty string` };
    }
  }
  const messages = value.messages ?? [];
  if (
    !Array.isArray(messages) ||
    !messages.every(
      (message) => isRecord(message) && typeof message.role === "string",
    )
  ) {
    return { ok: false, error: "messages must be AG-UI messages" };
  }
  for (const key of ["tools", "context", "resume"]) {
    if (value[key] !== undefined && !Array.isArray(value[key])) {
      return { ok: false, error: `${key} must be an array` };
    }
  }
  return {
    ok: true,
    input: {
      ...value,
      messages,
      tools: value.tools ?? [],
      context: value.context ?? [],
    } as RunAgentInput,
  };
}

/**
 * Split a run's messages at the last assistant message. A stock client resends
 * the whole conversation on every run, so what follows that message is the
 * only part the agent has not seen.
 */
export function readAgUiTurn(input: RunAgentInput): AgUiTurn {
  const messages = input.messages;
  let boundary = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "assistant") {
      boundary = index + 1;
      break;
    }
  }
  const added = messages.slice(boundary);
  return {
    prompt: added
      .flatMap((message) =>
        message.role === "user" ? [contentToText(message.content).trim()] : [],
      )
      .filter(Boolean)
      .join("\n\n"),
    toolResults: added.filter(
      (message): message is ToolMessage => message.role === "tool",
    ),
    resume: input.resume ?? [],
    history: messages.slice(0, boundary),
  };
}
