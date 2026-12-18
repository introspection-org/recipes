import { vi } from "vitest";
import {
  createRecipesExtension,
  type RecipesExtensionOptions,
} from "../../src/pi-extension.js";
import { createMockExtensionAPI } from "./mock-extension.js";

/** A Pi extension context in `cwd` whose model registry finds any model, with a key. */
export function extensionContext(
  cwd: string,
  notify: (...args: any[]) => unknown = vi.fn(),
): any {
  return {
    cwd,
    hasUI: true,
    ui: { notify, setWidget: vi.fn() },
    modelRegistry: {
      find: vi.fn((provider: string, id: string) => ({ provider, id })),
      getApiKeyAndHeaders: vi.fn(async () => ({
        ok: true,
        apiKey: "test-key",
      })),
    },
  };
}

/** The Recipes extension started on `recipeDir`'s `agent`, as `pi --recipe <dir> --agent <agent>` would. */
export async function startRecipeAgent(
  recipeDir: string,
  ctx: unknown,
  options: RecipesExtensionOptions = {},
  agent = "main",
) {
  const pi = createMockExtensionAPI();
  pi.flagValues.set("recipe", recipeDir);
  pi.flagValues.set("agent", agent);
  createRecipesExtension(options)(pi);
  await pi.emitExtensionEvent(
    { type: "session_start", reason: "startup" } as any,
    ctx,
  );
  return pi;
}
