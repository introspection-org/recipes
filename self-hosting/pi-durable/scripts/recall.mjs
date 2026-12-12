// Show a session remembering across requests: ask `what is N * 2`, then, from
// a new client that sends no history, `what is last answer - 1`. Only the
// session's stored conversation can answer 2N - 1. The host closes the
// session's harness when each response ends, so the second request reopens it
// from storage, on whichever instance serves it.
//   node scripts/recall.mjs <url> [--number N]              both turns
//   node scripts/recall.mjs <url> [--number N] --first      only the first,
//                                     printing `session <id>` to ask again with
//   node scripts/recall.mjs <url> [--number N] <sessionId>  only the follow-up,
//                                     on a session asked earlier (say, before a
//                                     restart or a redeploy)
//   node scripts/recall.mjs <url> --fresh                   the follow-up on a
//                                     session never asked, which must find no
//                                     last answer
// N is random unless given. Every request body is checked: the follow-up must
// carry the one new user message and nothing else.
import { HttpAgent } from "@ag-ui/client";

const args = process.argv.slice(2);
const url = args.shift();
let number;
let mode = "both";
let sessionId;
while (args.length > 0) {
  const arg = args.shift();
  if (arg === "--number") number = Number(args.shift());
  else if (arg === "--first") mode = "first";
  else if (arg === "--fresh") mode = "fresh";
  else {
    mode = "follow-up";
    sessionId = arg;
  }
}
if (!url || (number !== undefined && !Number.isInteger(number))) {
  throw new Error(
    "usage: node scripts/recall.mjs <url> [--number N] [--first | --fresh | sessionId]",
  );
}
const asked = number !== undefined;
number ??= 2 + Math.floor(Math.random() * 98);

function fail(message) {
  console.error(`FAIL  ${message}`);
  process.exit(1);
}

// What the client puts on the wire, read from the request itself.
const sent = [];
const send = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  if (typeof init.body === "string") sent.push(JSON.parse(init.body));
  return send(input, init);
};

/** One turn from a fresh client holding only `text`; returns the session id and the reply. */
async function ask(threadId, text) {
  const client = new HttpAgent({
    url,
    threadId,
    // Passes Vercel Deployment Protection, when the project has a bypass secret.
    headers: process.env.VERCEL_AUTOMATION_BYPASS_SECRET
      ? {
          "x-vercel-protection-bypass":
            process.env.VERCEL_AUTOMATION_BYPASS_SECRET,
        }
      : {},
  });
  client.messages.push({
    id: `user-${Date.now()}`,
    role: "user",
    content: text,
  });
  sent.length = 0;
  let session = threadId;
  await client.runAgent(
    {},
    {
      onEvent: ({ event }) => {
        if (event.type === "CUSTOM" && event.name === "session") {
          session = event.value.sessionId;
        }
      },
    },
  );
  const onWire = sent.flatMap((body) => body.messages ?? []);
  if (onWire.length !== 1 || onWire[0].role !== "user") {
    fail(`the client sent ${JSON.stringify(onWire)}, not one user message`);
  }
  console.log(
    `> ${text}   (thread ${threadId}; sent 1 user message, no history)`,
  );
  const reply = client.messages
    .filter((message) => message.role === "assistant")
    .map((message) => message.content)
    .join("\n");
  console.log(`< ${reply}\n`);
  return { session, reply };
}

const FOLLOW_UP = "what is last answer - 1";

if (mode === "fresh") {
  const { reply } = await ask(`never-asked-${Date.now()}`, FOLLOW_UP);
  if (!/no last answer/.test(reply)) {
    fail("a session never asked claimed a last answer");
  }
  console.log("ok    a session never asked has no last answer");
  process.exit(0);
}

if (mode !== "follow-up") {
  // A thread name of its own, so the first turn opens a new session.
  const first = await ask(`recall-${Date.now()}`, `what is ${number} * 2`);
  if (!new RegExp(`The answer is ${number * 2}\\.`).test(first.reply)) {
    fail(`the first turn did not answer ${number * 2}`);
  }
  sessionId = first.session;
  console.log(`session ${sessionId}`);
  if (mode === "first") process.exit(0);
  console.log("asking again from a new client\n");
}

const { reply } = await ask(sessionId, FOLLOW_UP);
const [, answer, last] =
  /The answer is (-?[\d.]+)\. The last answer was (-?[\d.]+)/.exec(reply) ?? [];
// Knowing N, the answer is exactly 2N - 1; on a session asked earlier with an
// unknown N, one less than the last answer it recalled.
const expected =
  mode === "follow-up" && !asked ? Number(last) - 1 : number * 2 - 1;
if (answer === undefined || Number(answer) !== expected) {
  fail(`the session did not recall its last answer (expected ${expected})`);
}
console.log(
  `ok    the session recalled ${last} from storage: ${last} - 1 = ${answer}`,
);
