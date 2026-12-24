import { setTimeout } from "node:timers/promises";

import { IntrospectionBrowser } from "../../src/browser/introspection.js";
import { anonymize, type Exchange } from "./browser-task-recording.js";

/** Runs in an agent's sandbox, and prints what the platform answered. */
const service = process.env.INTROSPECTION_TASK_BROWSER_SERVICE_URL;
const exchanges: Exchange[] = [];
const recording: typeof fetch = async (input, init) => {
  const url = String(input);
  const response = await fetch(input, init);
  const text = url === service ? "" : await response.clone().text();
  exchanges.push({
    method: init?.method ?? "GET",
    url: url === service ? "browser" : new URL(url).pathname,
    ...(init?.body ? { body: JSON.parse(init.body as string) as unknown } : {}),
    status: response.status,
    ...(text ? { response: JSON.parse(text) as unknown } : {}),
  });
  return response;
};

const browser = new IntrospectionBrowser(process.env, recording);
const { id } = await browser.start();
let ended = await browser.ended(id).finally(() => browser.stop(id));
for (let tries = 0; !ended && tries < 60; tries++) {
  await setTimeout(1_000);
  ended = await browser.ended(id);
}
if (!ended) throw new Error("The archived browser never ended");
process.stdout.write(JSON.stringify(anonymize(exchanges)));
