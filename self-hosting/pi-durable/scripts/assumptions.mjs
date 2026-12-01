// Checks, against a real pi-durable conversation, the assumptions the TLA+ model of the durable
// AG-UI source is built on (specs/agents/Durable.tla, D1 to D4). Run it after moving pi-durable:
//   node scripts/assumptions.mjs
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

const TOOL_MS = 400;

/** A conversation whose every run makes one slow tool call, so a run can be caught working. */
async function open() {
  const faux = fauxProvider();
  const reply = (conversation) =>
    conversation.messages.at(-1)?.role === "toolResult"
      ? fauxAssistantMessage("done")
      : fauxAssistantMessage([fauxToolCall("slow", {})], {
          stopReason: "toolUse",
        });
  faux.setResponses(Array.from({ length: 50 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  const slow = defineTool({
    name: "slow",
    description: "Takes a while",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      await sleep(TOOL_MS);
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
  return { harness, conversation, faux };
}

const submit = (conversation, requestId) =>
  conversation.submit(
    { type: "input", content: requestId, requestId },
    context,
  );
const working = () => sleep(TOOL_MS / 4);
const status = async (submission) => (await submission.status(context)).status;

const checks = {
  async "D1 a turn submitted while a run works queues, and starts when that run answers"() {
    const { harness, conversation, faux } = await open();
    const first = await submit(conversation, "first");
    await working();
    const second = await submit(conversation, "second");
    assert.equal(await status(second), "queued");
    assert.equal((await first.wait(context)).status, "done");
    const callsWhenFirstAnswered = faux.state.callCount;
    assert.equal((await second.wait(context)).status, "done");
    // The second turn's model calls all come after the first run answered.
    assert.equal(callsWhenFirstAnswered, 2);
    assert.equal(faux.state.callCount, 4);
    await harness.close(context);
  },

  async "D2 a submission's abort withdraws a queued turn, and answers already_placed or settled otherwise"() {
    const { harness, conversation } = await open();
    const first = await submit(conversation, "first");
    await working();
    const second = await submit(conversation, "second");
    assert.equal(await second.abort(context), "aborted");
    assert.equal(await first.abort(context), "already_placed");
    assert.equal((await first.wait(context)).status, "done");
    assert.equal(await first.abort(context), "settled");
    assert.equal((await second.wait(context)).status, "unanswered");
    await harness.close(context);
  },

  async "D3 aborting the conversation stops the working run and withdraws every queued turn"() {
    const { harness, conversation } = await open();
    const first = await submit(conversation, "first");
    await working();
    const second = await submit(conversation, "second");
    await conversation.abort(context);
    assert.equal((await first.wait(context)).status, "unanswered");
    assert.equal((await second.wait(context)).status, "unanswered");
    await harness.close(context);
  },

  async "D4 a turn submitted again under its request id is the same, already settled submission"() {
    const { harness, conversation, faux } = await open();
    const first = await submit(conversation, "first");
    const settled = await first.wait(context);
    const calls = faux.state.callCount;
    const again = await submit(conversation, "first");
    assert.equal(again.id, first.id);
    assert.deepEqual(await again.wait(context), settled);
    assert.equal(faux.state.callCount, calls);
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
      `FAIL  ${name}\n      ${error.message.split("\n").join("\n      ")}`,
    );
  }
}
process.exit(failed ? 1 : 0);
