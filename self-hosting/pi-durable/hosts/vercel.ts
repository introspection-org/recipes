/**
 * Vercel host: the session's storage is a Workflow World, and a wake reopens
 * the session with this opener. `withDurableHarness` finds the `resumeWith`
 * call and loads this module in the route that consumes the queue.
 */
import { resumeWith } from "durable-harness/pi-durable";
import { openHarness } from "../agent/agent";

const agentEnv = {
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  AGENT_MODEL: process.env.AGENT_MODEL,
};

export const open = resumeWith((storage) => openHarness(storage, agentEnv));
