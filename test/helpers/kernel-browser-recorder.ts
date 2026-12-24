import { Kernel } from "../../src/browser/kernel.js";
import { anonymize, type Exchange } from "./browser-task-recording.js";

const ID = "00000000-0000-4000-8000-000000000001";

/** Prints what Kernel answered; the connect URL and every other text left out. */
const exchanges: Exchange[] = [];
const recording: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  const text = await response.clone().text();
  exchanges.push({
    method: init?.method ?? "GET",
    url: new URL(String(input)).pathname,
    ...(init?.body ? { body: JSON.parse(init.body as string) as unknown } : {}),
    status: response.status,
    ...(text ? { response: JSON.parse(text) as unknown } : {}),
  });
  return response;
};

// Here the key itself takes the place of the locator the egress would swap.
const kernel = new Kernel(
  {
    INTROSPECTION_EGRESS_URL: "https://unused.example.com",
    INTROSPECTION_TOKEN: process.env.KERNEL_API_KEY,
  },
  recording,
);
const { id } = await kernel.start({
  allowedDomains: ["example.com", "*.example.com"],
});
await kernel.ended(id).finally(() => kernel.stop(id));
const recorded = anonymize(
  JSON.parse(JSON.stringify(exchanges).replaceAll(id, ID)) as Exchange[],
);
// What it asked for is this file's own.
recorded[0]!.body = exchanges[0]!.body;
process.stdout.write(JSON.stringify(recorded));
