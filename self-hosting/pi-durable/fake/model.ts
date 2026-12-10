/**
 * The fake model: a script, not an LLM, for tests and for trying the example
 * with no credential: `AGENT_MODEL=fake/scripted` selects it, and a host
 * registers the `fake` provider only when a model setting names it. It reads the
 * conversation, as a model does: a tool result gets the answer; `what is 2+2`
 * gets arithmetic, where `last answer` is the previous answer in the
 * conversation, so a later request shows what the session remembered;
 * `run: <command>` a call to `bash`, on a host with a workspace; anything else
 * a call to the hello server's `echo`, or a code mode script that calls it, or for its link when it is not connected. That keeps a run resumed in a new
 * process on the same path.
 */
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getCurrentTools,
  type FauxResponseStep,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ProviderSetup } from "../agent/models";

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

/** The echo tool of the `hello` MCP server, or code mode when the model reaches it only from scripts. */
function echoCall(conversation: TranscriptContext, message: string) {
  const names = getCurrentTools(conversation.messages).map((tool) => tool.name);
  const echo = names.find((name) => name.endsWith("__echo"));
  if (echo) return fauxToolCall(echo, { message });
  // A server the user has not connected offers only the tool that returns the link.
  const connect = names.find((name) => name.endsWith("__connect"));
  if (connect) return fauxToolCall(connect, {});
  if (names.includes("codemode"))
    return fauxToolCall("codemode", {
      code: `return await tools.mcp__hello__echo({ message: ${JSON.stringify(message)} });`,
    });
  throw new Error("The scripted model found no echo tool to call");
}

/**
 * The `fake` provider: `fake/scripted` answers with the script above, and
 * `fake/failing` fails every request, to exercise the fallback. Select one
 * with `AGENT_MODEL` or `AGENT_FALLBACK_MODEL`, as any other model.
 */
export function fakeModels(): ProviderSetup {
  const faux = fauxProvider({
    provider: "fake",
    models: [{ id: "scripted" }, { id: "failing" }],
    tokensPerSecond: 40,
  });
  const reply: FauxResponseStep = (conversation, _options, _state, model) => {
    if (model.id === "failing")
      return fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "fake/failing fails every request",
      });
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
        echoCall(conversation, textOf(last?.content)),
      ],
      { stopReason: "toolUse" },
    );
  };
  // The provider takes a finite script: one step per model call.
  faux.setResponses(Array.from({ length: 1000 }, () => reply));
  return { provider: faux.provider };
}
