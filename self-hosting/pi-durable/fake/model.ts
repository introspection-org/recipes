/**
 * The fake model: a script, not an LLM, for tests and for trying the example
 * with no credential. Hosts use it only when `SCRIPTED_MODEL=1` asks for it. It reads the
 * conversation, as a model does: a tool result gets the answer; `what is 2+2`
 * gets arithmetic, where `last answer` is the previous answer in the
 * conversation, so a later request shows what the session remembered;
 * `run: <command>` a call to `bash`, on a host with a workspace; anything else
 * a call to `echo` with the user's message. That keeps a run resumed in a new
 * process on the same path.
 */
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import type { ModelChoice } from "../agent/models";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (part?.type === "text" ? String(part.text) : ""))
          .join("")
      : "";

const ANSWER = /The answer is (-?\d+(?:\.\d+)?)/;

/**
 * Evaluate `what is <expression>` over numbers and `+ - * /`, where `last
 * answer` stands for the conversation's previous answer. Returns undefined for
 * any other message, and a reply saying so when there is no previous answer.
 */
function arithmetic(
  question: string,
  previous: number | undefined,
): string | undefined {
  const asked = /^\s*what\s+is\s+(.+?)\s*\??\s*$/i.exec(question)?.[1];
  if (!asked) return undefined;
  const usesLast = /\blast\s+answer\b/i.test(asked);
  if (usesLast && previous === undefined) {
    return "There is no last answer in this conversation yet.";
  }
  const expression = asked.replace(
    /\b(?:the\s+)?last\s+answer\b/gi,
    ` ${String(previous)} `,
  );
  const tokens = expression.match(/\d+(?:\.\d+)?|[-+*/]|\S/g) ?? [];
  let at = 0;
  const number = (): number => {
    const sign = tokens[at] === "-" ? (at++, -1) : 1;
    const token = tokens[at++];
    if (token === undefined || !/^\d/.test(token)) throw new Error("NaN");
    return sign * Number(token);
  };
  const product = (): number => {
    let value = number();
    while (tokens[at] === "*" || tokens[at] === "/") {
      value = tokens[at++] === "*" ? value * number() : value / number();
    }
    return value;
  };
  try {
    let value = product();
    while (tokens[at] === "+" || tokens[at] === "-") {
      value = tokens[at++] === "+" ? value + product() : value - product();
    }
    if (at !== tokens.length || !Number.isFinite(value)) return undefined;
    return usesLast
      ? `The answer is ${value}. The last answer was ${previous}, read from this session's stored conversation.`
      : `The answer is ${value}.`;
  } catch {
    return undefined;
  }
}

export function scriptedModel(): ModelChoice {
  const faux = fauxProvider({ tokensPerSecond: 40 });
  const reply: FauxResponseStep = (conversation) => {
    const last = conversation.messages.at(-1);
    if (last?.role === "toolResult") {
      return fauxAssistantMessage(
        last.toolName === "bash"
          ? `The command printed: ${textOf(last.content)}`
          : `The hello MCP server answered: ${textOf(last.content)}`,
      );
    }
    const command = /^\s*run:\s*(.+)$/is.exec(textOf(last?.content))?.[1];
    if (command) {
      return fauxAssistantMessage(
        [fauxText("Running it."), fauxToolCall("bash", { command })],
        { stopReason: "toolUse" },
      );
    }
    const previous = conversation.messages
      .filter((message) => message.role === "assistant")
      .map((message) => ANSWER.exec(textOf(message.content))?.[1])
      .findLast((answer) => answer !== undefined);
    const answer = arithmetic(
      textOf(last?.content),
      previous === undefined ? undefined : Number(previous),
    );
    if (answer) return fauxAssistantMessage(answer);
    return fauxAssistantMessage(
      [
        fauxText("Let me ask the hello MCP server."),
        fauxToolCall("echo", { message: textOf(last?.content) }),
      ],
      { stopReason: "toolUse" },
    );
  };
  // The provider takes a finite script: one step per model call.
  faux.setResponses(Array.from({ length: 1000 }, () => reply));
  return { provider: faux.provider, modelId: faux.getModel().id };
}
