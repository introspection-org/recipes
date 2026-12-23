import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import type { RecipePackageBrowser } from "../recipe/package.js";
import {
  BROWSER_TOOL_NAME,
  type BrowserRecordingStore,
  createBrowserExtension,
} from "./index.js";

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
    storeBrowserRecording?: BrowserRecordingStore;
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
        ...(options.storeBrowserRecording && recording !== "none"
          ? {
              recording: {
                store: options.storeBrowserRecording,
                maskText: recording === "masked",
              },
            }
          : {}),
        ...(options.env ? { env: options.env } : {}),
      }),
    },
    toolNames: [BROWSER_TOOL_NAME],
  };
}
