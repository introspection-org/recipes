// Show a session remembering across requests: ask `what is 2+2`, then, from a
// new client that sends no history, `what is last answer -1`. Only the
// session's stored conversation can answer 3. The host closes the session's
// harness when each response ends, so the second request reopens it from
// storage, on whichever instance serves it.
//   node scripts/recall.mjs <url>               both turns
//   node scripts/recall.mjs <url> <sessionId>   only the follow-up, on a session
//                                               asked earlier (say, before a
//                                               restart or a redeploy)
import { HttpAgent } from "@ag-ui/client";

const [url, existing] = process.argv.slice(2);
if (!url) throw new Error("usage: node scripts/recall.mjs <url> [sessionId]");

/** One turn from a fresh client holding only `text`; returns the session id and the reply. */
async function ask(threadId, text) {
  const client = new HttpAgent({ url, threadId });
  client.messages.push({ id: `user-${Date.now()}`, role: "user", content: text });
  console.log(`> ${text}   (thread ${threadId}, ${client.messages.length} message sent)`);
  let sessionId = threadId;
  await client.runAgent(
    {},
    {
      onEvent: ({ event }) => {
        if (event.type === "CUSTOM" && event.name === "session") {
          sessionId = event.value.sessionId;
        }
      },
    },
  );
  const reply = client.messages
    .filter((message) => message.role === "assistant")
    .map((message) => message.content)
    .join("\n");
  console.log(`< ${reply}\n`);
  return { sessionId, reply };
}

let sessionId = existing;
if (!sessionId) {
  // A thread name of its own, so the first turn opens a new session.
  ({ sessionId } = await ask(`recall-${Date.now()}`, "what is 2+2"));
  console.log(`session ${sessionId} stored; asking again from a new client\n`);
}
const { reply } = await ask(sessionId, "what is last answer -1");
// 3 after `what is 2+2`; on a session asked before, one less than its last answer.
const [, answer, last] =
  /The answer is (-?[\d.]+)\. The last answer was (-?[\d.]+)/.exec(reply) ?? [];
if (
  answer === undefined ||
  Number(answer) !== Number(last) - 1 ||
  (!existing && Number(answer) !== 3)
) {
  console.error("FAIL  the session did not recall its last answer");
  process.exit(1);
}
console.log("ok    the session recalled its last answer from storage");
