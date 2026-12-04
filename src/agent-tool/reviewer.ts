/**
 * The built-in reviewer the `agent` tool's `review` action starts. It is not
 * a Recipe agent: no agent file declares it and it is never in a Recipe's
 * agent list. A review run selects it from a copy of the Recipe that adds it,
 * so it runs through the same child-session path as any subagent.
 */

import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { recipesPackagePath } from "../recipe/companions.js";
import type { ResolvedRecipe, ResolvedRecipeAgent } from "../recipe/resolve.js";

/** The model a review runs on when the call names none. */
export const DEFAULT_REVIEW_MODEL = "openai/gpt-6.2-astra";

/** The thinking level a review runs at when the call names none. */
export const DEFAULT_REVIEW_THINKING_LEVEL: ThinkingLevel = "medium";

/** The reviewer's agent name, as its run lines and events show it. */
export const REVIEWER_AGENT = "reviewer";

/** The most a reviewer reads with: it never edits or delegates. */
const READ_TOOLS = ["read", "bash", "grep", "find", "ls"];

/**
 * The reviewer's tools: those of `READ_TOOLS` its caller has, never more.
 * `send_message` comes apart from them, as every subagent has it.
 */
function reviewerTools(callerTools: readonly string[]): string[] {
  return READ_TOOLS.filter((tool) => callerTools.includes(tool));
}

/** How to review a change: the reviewer always has it. */
export const REVIEWER_SKILL = recipesPackagePath("skills/reviewer/SKILL.md");

/** How to brief a reviewer and act on its reply: offered with the `agent` tool. */
export const REVIEW_SKILL = recipesPackagePath("skills/review/SKILL.md");

/** What a review run is asked to run on. */
export interface ReviewOptions {
  /** `<provider>/<model_id>`, resolved as a subagent's `ai.model` is. */
  model: string;
  thinkingLevel: ThinkingLevel;
  /** The calling agent's own tools: the reviewer has its read tools, never more. */
  callerTools: readonly string[];
}

/** What the reviewer can do with `tools`, for its prompt. */
function toolsLine(tools: readonly string[]): string {
  if (tools.includes("bash"))
    return "Your tools read files and run commands; use them to gather evidence, never to change the repository.";
  if (tools.length > 0)
    return "Your tools read files and run no commands: review the files your brief names, and list the checks you could not run in `not_verified`.";
  return "You have no tools to read files or run commands: review the brief alone, and list everything you could not check in `not_verified`.";
}

function reviewerPrompt(tools: readonly string[]): string {
  // Pi lists skills only to a session that can read them (`read` or `bash`):
  // without either, the skill is the prompt's.
  const listed = tools.includes("read") || tools.includes("bash");
  return [
    "You are a reviewer. Another agent wrote a change and started you to review it.",
    listed
      ? "Read the `reviewer` skill in full before you start, and follow it: you change nothing and you reply with its JSON only."
      : "Follow the `reviewer` skill below: you change nothing and you reply with its JSON only.",
    toolsLine(tools),
    ...(listed
      ? []
      : [
          readFileSync(REVIEWER_SKILL, "utf8").replace(
            /^---\n[\s\S]*?\n---\n/,
            "",
          ),
        ]),
  ].join("\n");
}

function reviewerAgent(
  recipe: ResolvedRecipe,
  review: ReviewOptions,
): ResolvedRecipeAgent {
  const tools = reviewerTools(review.callerTools);
  return {
    recipeDir: recipe.recipeDir,
    manifest: recipe.manifest,
    name: REVIEWER_AGENT,
    definition: {
      name: REVIEWER_AGENT,
      model: { name: review.model, thinkingLevel: review.thinkingLevel },
      tools,
      skills: [],
      subagents: [],
    },
    subagents: new Map(),
    modelSpec: review.model,
    thinkingLevel: review.thinkingLevel,
    tools,
    skillPaths: [REVIEWER_SKILL],
    promptPaths: [],
    extensionPaths: [],
    // The reviewer's whole prompt: nothing of the Recipe's own agents reaches it.
    systemPromptOverride: () => reviewerPrompt(tools),
  };
}

/** The `agent` tool's skills: offered to an agent that has the tool. */
export function agentToolSkills(hasAgentTool: boolean): string[] {
  return hasAgentTool ? [REVIEW_SKILL] : [];
}

/**
 * The Recipe a run selects its agent from: for a review, `recipe` with the
 * reviewer added, so selecting `REVIEWER_AGENT` returns it on the run's model
 * and thinking level while every other name selects as before; otherwise
 * `recipe` itself.
 */
export function reviewerRecipe(
  recipe: ResolvedRecipe,
  review: ReviewOptions | undefined,
): ResolvedRecipe {
  if (!review) return recipe;
  const reviewer = reviewerAgent(recipe, review);
  return {
    recipeDir: recipe.recipeDir,
    manifest: recipe.manifest,
    resources: recipe.resources,
    agents: recipe.agents,
    selectAgent: (name) =>
      name === REVIEWER_AGENT ? reviewer : recipe.selectAgent(name),
  };
}
