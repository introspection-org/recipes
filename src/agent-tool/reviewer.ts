/**
 * The built-in reviewer the `agent` tool's `review` action starts. It is not
 * a Recipe agent: no agent file declares it and it is never in a Recipe's
 * agent list. A review run selects it from a copy of the Recipe that adds it,
 * so it runs through the same child-session path as any subagent.
 */

import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { recipesPackagePath } from "../recipe/companions.js";
import type { ApiLocalConfig } from "../api-bindings.js";
import type { RecipePackageManifest } from "../recipe/package.js";
import type { ResolvedRecipe, ResolvedRecipeAgent } from "../recipe/resolve.js";

/** The model a review runs on when the call names none. */
export const DEFAULT_REVIEW_MODEL = "openai/gpt-6.2-astra";

/** The thinking level a review runs at when the call names none. */
export const DEFAULT_REVIEW_THINKING_LEVEL: ThinkingLevel = "medium";

/** The reviewer's agent name, as its run lines and events show it. */
export const REVIEWER_AGENT = "reviewer";

/** The most a reviewer reads with: it never runs commands, edits or delegates. */
const READ_TOOLS = ["read", "grep", "find", "ls"];

/**
 * The reviewer's tools: those of `READ_TOOLS` its caller has, never more.
 * `send_message` comes apart from them, as every subagent has it.
 */
function reviewerTools(callerTools: readonly string[]): string[] {
  return READ_TOOLS.filter((tool) => callerTools.includes(tool));
}

/**
 * The caller's tools a reviewer may have: those active, and Pi's own. The
 * reviewer's session runs Pi's built-ins, so a tool a host or an extension
 * registers (one gating `read`, say) is never passed on as Pi's.
 */
export function builtinTools(
  all: readonly { name: string; sourceInfo: { source: string } }[],
  active: readonly string[],
): string[] {
  return all
    .filter((tool) => tool.sourceInfo.source === "builtin")
    .map((tool) => tool.name)
    .filter((name) => active.includes(name));
}

/**
 * How to ask for a review and how to do one: offered with the `agent` tool,
 * and inlined in the reviewer's prompt, which has it follow "Doing a review".
 */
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
  return tools.length > 0
    ? "Your tools read files and run no commands: check the brief's diff against the files, and list what you could not check in `not_verified`."
    : "You have no tools to read files or run commands: review the brief alone, and list everything you could not check in `not_verified`.";
}

/** The reviewer's whole prompt: its tools, then the `review` skill, so it reads no skill. */
function reviewerPrompt(tools: readonly string[]): string {
  const skill = readFileSync(REVIEW_SKILL, "utf8")
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .trim();
  return [
    "You are a reviewer. Another agent wrote a change and started you to review it.",
    'Follow "Doing a review" in the guide below: you change nothing and you reply with its JSON only.',
    toolsLine(tools),
    "",
    skill,
  ].join("\n");
}

/**
 * The Recipe's manifest without the connectors it declares (channels,
 * documents, productivity, search, issues, signature): the reviewer uses none,
 * and loading one it has no tool for can refuse to start, as a channel that
 * requires a reply does.
 */
function withoutConnectors(manifest: RecipePackageManifest) {
  const {
    channels: _channels,
    documents: _documents,
    productivity: _productivity,
    search: _search,
    issues: _issues,
    signature: _signature,
    ...rest
  } = manifest;
  return rest;
}

/** A review run's API bindings: none, as it loads no connector a host could bind. */
export const REVIEWER_API_BINDINGS: ApiLocalConfig = { apis: [] };

function reviewerAgent(
  recipe: ResolvedRecipe,
  review: ReviewOptions,
): ResolvedRecipeAgent {
  const tools = reviewerTools(review.callerTools);
  return {
    recipeDir: recipe.recipeDir,
    manifest: withoutConnectors(recipe.manifest),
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
    skillPaths: [],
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
    manifest: withoutConnectors(recipe.manifest),
    resources: recipe.resources,
    agents: recipe.agents,
    selectAgent: (name) =>
      name === REVIEWER_AGENT ? reviewer : recipe.selectAgent(name),
  };
}
