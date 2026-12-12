/**
 * The models a host runs: its providers, `AGENT_MODEL` and
 * `AGENT_FALLBACK_MODEL`, and the fake provider when either names it.
 */
import {
  modelConfig,
  type ModelConfig,
  type ProviderSetup,
} from "../agent/models";
import { fakeModels } from "../fake/model";

export interface ModelEnv {
  /** The primary, as `provider/model`. Unset: the first provider's default. */
  AGENT_MODEL?: string;
  /** Answers when the primary fails before answering, as `provider/model`. */
  AGENT_FALLBACK_MODEL?: string;
}

export function hostModels(
  providers: ProviderSetup[],
  env: ModelEnv,
  missing: string,
): ModelConfig {
  const wantsFake = [env.AGENT_MODEL, env.AGENT_FALLBACK_MODEL].some((ref) =>
    ref?.startsWith("fake/"),
  );
  return modelConfig(
    wantsFake ? [...providers, fakeModels()] : providers,
    env,
    missing,
  );
}
