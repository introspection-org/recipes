/**
 * Which model a host runs: its gateway, or the fake one when asked for.
 */
import type { ModelChoice } from "../agent/models";
import { scriptedModel } from "../fake/model";

/**
 * The host's gateway model, or the scripted one when `scripted` is `1`. A
 * host with neither refuses to start rather than answer with a script.
 */
export function chooseModel(
  gateway: ModelChoice | undefined,
  scripted: string | undefined,
  missing: string,
): ModelChoice {
  if (scripted === "1") return scriptedModel();
  if (gateway) return gateway;
  throw new Error(
    `No model: set ${missing}, or SCRIPTED_MODEL=1 for the scripted one`,
  );
}
