// Runs createDurableAgUiAgent against a real pi-durable conversation through the scenarios the
// TLA+ model explores (specs/agents/Durable.tla), and checks the model's invariants on what the
// code actually did. Two requests share one conversation, as two clients on one thread would.
//   node scripts/conformance.mjs
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createDurableAgUiAgent } from "@introspection-ai/recipes/ag-ui";

const TOOL_MS = 400;
const pause = (ms) => sleep(ms);
const textOf = (content) =>
  typeof content === "string"
    ? content
    : content.map((part) => part.text ?? "").join("");

/** A conversation whose every run makes one slow tool call, then answers with the turn's own text. */
async function open() {
  const faux = fauxProvider();
  const reply = (conversation) => {
    const messages = conversation.messages;
    if (messages.at(-1)?.role !== "toolResult") {
      return fauxAssistantMessage([fauxToolCall("slow", {})], {
        stopReason: "toolUse",
      });
    }
    const asked = messages.findLast((message) => message.role === "user");
    return fauxAssistantMessage(`answer to ${textOf(asked.content)}`);
  };
  faux.setResponses(Array.from({ length: 50 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  const slow = defineTool({
    name: "slow",
    description: "Takes a while",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      await pause(TOOL_MS);
      return { output: [{ type: "text", text: "ok" }] };
    },
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "slow", tools: [slow] }));
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry },
    context,
  );
  const model = faux.getModel();
  const conversation = await harness.root(context, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  });
  return { harness, conversation };
}

/** One AG-UI request: its events, its outcome, and a way to close its connection. */
function request(conversation, runId, onDisconnect) {
  const controller = new globalThis.AbortController();
  const agent = createDurableAgUiAgent(conversation, { context, onDisconnect });
  const input = {
    threadId: "thread",
    runId,
    messages: [{ id: runId, role: "user", content: runId }],
    tools: [],
    context: [],
  };
  const events = [];
  const done = (async () => {
    try {
      for await (const event of agent.run(input, controller.signal))
        events.push(event);
      return "ended";
    } catch (error) {
      return `error:${error.code ?? error.message}`;
    }
  })();
  const text = () =>
    events
      .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
      .map((event) => event.delta)
      .join("");
  return { done, text, disconnect: () => controller.abort() };
}

/** How a turn submitted under `runId` ended, read from the conversation itself. */
async function outcome(conversation, runId) {
  const submission = await conversation.submit(
    { type: "input", content: runId, requestId: runId },
    context,
  );
  return (await submission.wait(context)).status;
}

const checks = {
  async "ownOutputOnly: two requests on one conversation each report only their own run"() {
    const { harness, conversation } = await open();
    const first = request(conversation, "first", "detach");
    await pause(TOOL_MS / 4);
    const second = request(conversation, "second", "detach");
    assert.equal(await first.done, "ended");
    assert.equal(await second.done, "ended");
    assert.equal(first.text(), "answer to first");
    assert.equal(second.text(), "answer to second");
    await harness.close(context);
  },

  async "finishedRunReadBack: a finished run retried while another runs is read back whole"() {
    const { harness, conversation } = await open();
    assert.equal(await request(conversation, "first", "detach").done, "ended");
    const later = request(conversation, "later", "detach");
    await pause(TOOL_MS / 4);
    const retry = request(conversation, "first", "detach");
    assert.equal(await retry.done, "ended");
    assert.equal(retry.text(), "answer to first");
    assert.equal(await later.done, "ended");
    assert.equal(later.text(), "answer to later");
    await harness.close(context);
  },

  async "noEarlierTurnStopped: a queued turn whose client leaves is withdrawn, and the run ahead finishes"() {
    const { harness, conversation } = await open();
    const ahead = request(conversation, "ahead", "detach");
    await pause(TOOL_MS / 4);
    const mine = request(conversation, "mine", "abort");
    await pause(TOOL_MS / 4);
    mine.disconnect();
    await mine.done;
    assert.equal(await ahead.done, "ended");
    assert.equal(ahead.text(), "answer to ahead");
    assert.equal(await outcome(conversation, "ahead"), "done");
    assert.equal(await outcome(conversation, "mine"), "unanswered");
    assert.equal(mine.text(), "");
    await harness.close(context);
  },

  async "leftClientIsActedOn: a working run whose client leaves is stopped"() {
    const { harness, conversation } = await open();
    const mine = request(conversation, "mine", "abort");
    await pause(TOOL_MS / 4);
    mine.disconnect();
    await mine.done;
    assert.equal(await outcome(conversation, "mine"), "unanswered");
    assert.equal(mine.text(), "");
    await harness.close(context);
  },

  async "detach: a run whose client leaves finishes, and is read back by a retry"() {
    const { harness, conversation } = await open();
    const mine = request(conversation, "mine", "detach");
    await pause(TOOL_MS / 4);
    mine.disconnect();
    await mine.done;
    const retry = request(conversation, "mine", "detach");
    assert.equal(await retry.done, "ended");
    assert.equal(retry.text(), "answer to mine");
    await harness.close(context);
  },

  async "witness: a turn queued behind a working run goes with it when that run's client leaves"() {
    const { harness, conversation } = await open();
    const mine = request(conversation, "mine", "abort");
    await pause(TOOL_MS / 4);
    const behind = request(conversation, "behind", "detach");
    await pause(TOOL_MS / 4);
    mine.disconnect();
    await mine.done;
    assert.equal(await behind.done, "error:unanswered");
    assert.equal(await outcome(conversation, "behind"), "unanswered");
    await harness.close(context);
  },
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
  try {
    await check();
    console.log(`ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(
      `FAIL  ${name}\n      ${String(error.message).split("\n").slice(0, 6).join("\n      ")}`,
    );
  }
}
process.exit(failed ? 1 : 0);
