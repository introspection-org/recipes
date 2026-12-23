import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import type { RecipeAgentDecisionConfig } from "../recipe/model.js";
import type { RecipePackageBrowser } from "../recipe/package.js";
import { offersBrowserRun } from "./decision.js";
import { BROWSER_TOOL_NAME, createBrowserExtension } from "./index.js";
import { browserRecordingsDir } from "./recording.js";

export interface LoadedRecipeBrowser {
  extension?: { owner: string; factory: ExtensionFactory };
  toolNames: string[];
}

/**
 * The browser is platform-provided, not a provider package: without
 * `pi.browser`, or when the agent does not select `browser`, nothing loads.
 */
export function loadRecipeBrowser(
  declaration: RecipePackageBrowser | undefined,
  agentTools: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    /** The agent's `ai.decision`; without it the tool has no `run`. */
    decision?: RecipeAgentDecisionConfig;
  } = {},
): LoadedRecipeBrowser {
  if (
    !declaration ||
    !agentTools.includes(BROWSER_TOOL_NAME) ||
    declaration.commands?.length === 0
  ) {
    return { toolNames: [] };
  }
  const recording = declaration.recording ?? "none";
  const dir =
    recording === "none"
      ? undefined
      : browserRecordingsDir(
          options.env ?? process.env,
          options.cwd ?? process.cwd(),
        );
  return {
    extension: {
      owner: "<browser>",
      factory: createBrowserExtension({
        tools: [BROWSER_TOOL_NAME],
        ...(declaration.commands !== undefined
          ? { commands: declaration.commands }
          : {}),
        ...(declaration.allowedDomains !== undefined
          ? { allowedDomains: declaration.allowedDomains }
          : {}),
        ...(offersBrowserRun(declaration, agentTools, options.decision)
          ? { decision: options.decision }
          : {}),
        ...(dir !== undefined
          ? { recording: { dir, maskText: recording === "masked" } }
          : {}),
        ...(options.env ? { env: options.env } : {}),
      }),
    },
    toolNames: [BROWSER_TOOL_NAME],
  };
}
