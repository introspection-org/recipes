import { describe, expect, it } from "vitest";
import {
  applyRecipeSystemPrompt,
  type SystemPromptEvent,
  type SystemPromptLaunchState,
} from "../src/recipe/skills-prompt.js";
import type { RecipeSystemInstructions } from "../src/recipe/agent.js";

function apply(
  recipe: { system?: string; instructions?: RecipeSystemInstructions },
  options: SystemPromptEvent["systemPromptOptions"] = {},
) {
  const launchState: SystemPromptLaunchState = {
    resolvedRecipe: {
      resources: { hasSystemPrompt: recipe.system !== undefined },
    },
    resolved: {
      definition: { systemInstructions: recipe.instructions },
      systemPromptOverride(base) {
        const prompt = recipe.system ?? base;
        const instructions = recipe.instructions;
        if (!instructions) return prompt;
        if (instructions.mode === "replace") return instructions.content;
        return [prompt, instructions.content].filter(Boolean).join("\n\n");
      },
    },
  };
  applyRecipeSystemPrompt({ systemPromptOptions: options }, launchState);
  return options;
}

describe("applyRecipeSystemPrompt", () => {
  const piFound = {
    appendSystemPrompt: "Pi's APPEND_SYSTEM.md",
    contextFiles: [{ path: "AGENTS.md", content: "Project rules" }],
  };

  it("leaves Pi's prompt unchanged when the Recipe has no prompt of its own", () => {
    expect(apply({}, { ...piFound })).toEqual(piFound);
  });

  it("puts append instructions after Pi's prompt", () => {
    expect(
      apply(
        { instructions: { mode: "append", content: "Agent instructions" } },
        { ...piFound },
      ),
    ).toEqual({
      ...piFound,
      appendSystemPrompt: "Pi's APPEND_SYSTEM.md\n\nAgent instructions",
    });
  });

  it("puts SYSTEM.md or replace instructions in place of Pi's prompt and what Pi found", () => {
    expect(apply({ system: "Recipe prompt" }, { ...piFound })).toEqual({
      customPrompt: "Recipe prompt",
      appendSystemPrompt: "",
      contextFiles: [],
    });
    expect(
      apply(
        {
          system: "Recipe prompt",
          instructions: { mode: "append", content: "Agent instructions" },
        },
        { ...piFound },
      ).customPrompt,
    ).toBe("Recipe prompt\n\nAgent instructions");
    expect(
      apply(
        { instructions: { mode: "replace", content: "Agent prompt" } },
        { ...piFound },
      ),
    ).toEqual({
      customPrompt: "Agent prompt",
      appendSystemPrompt: "",
      contextFiles: [],
    });
  });
});
