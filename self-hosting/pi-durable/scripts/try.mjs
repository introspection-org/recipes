// Send one turn to a host with a stock AG-UI client and print what came back.
//   node scripts/try.mjs <url> [threadId] [message]
//   RUN_ID=<id> node scripts/try.mjs ...   retry or rejoin the run with that id
//   AUTH_TOKEN=<jwt> node scripts/try.mjs ...   send the user's JWT, e.g. a Supabase access token
//   VERCEL_AUTOMATION_BYPASS_SECRET=<secret> node scripts/try.mjs ...   pass Vercel Deployment Protection
import { HttpAgent } from "@ag-ui/client";

const [url, threadId = "thread-1", text = "Do I need an umbrella in Paris?"] =
  process.argv.slice(2);
if (!url)
  throw new Error("usage: node scripts/try.mjs <url> [threadId] [message]");

const client = new HttpAgent({
  url,
  threadId,
  headers: {
    ...(process.env.AUTH_TOKEN
      ? { authorization: `Bearer ${process.env.AUTH_TOKEN}` }
      : {}),
    ...(process.env.VERCEL_AUTOMATION_BYPASS_SECRET
      ? {
          "x-vercel-protection-bypass":
            process.env.VERCEL_AUTOMATION_BYPASS_SECRET,
        }
      : {}),
  },
});
client.messages.push({ id: `user-${Date.now()}`, role: "user", content: text });
const started = Date.now();
// A run id sent again joins the run it started, so RUN_ID retries one after a restart.
await client.runAgent(process.env.RUN_ID ? { runId: process.env.RUN_ID } : {}, {
  onEvent: ({ event }) => {
    const detail =
      event.delta ?? event.toolCallName ?? event.name ?? event.message ?? "";
    console.log(
      `${String(Date.now() - started).padStart(5)}ms ${event.type} ${JSON.stringify(detail).slice(0, event.type === "RUN_ERROR" ? undefined : 60)}`,
    );
    // A failed run fails the command, so a script can check a deployment with it.
    if (event.type === "RUN_ERROR") process.exitCode = 1;
    if (event.type === "CUSTOM" && event.name === "session") {
      console.log(`       session id: ${event.value.sessionId}`);
    }
  },
});
console.log("\nmessages the client now holds:");
for (const message of client.messages) {
  const calls = message.toolCalls
    ?.map((call) => `${call.function.name}(${call.function.arguments})`)
    .join(", ");
  const content =
    typeof message.content === "string" ? message.content.trim() : "";
  console.log(
    `  ${message.role.padEnd(9)} ${content}${calls ? ` [${calls}]` : ""}`,
  );
}
