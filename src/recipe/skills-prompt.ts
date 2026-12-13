import { readFileSync } from "node:fs";
import {
  loadSkills,
  stripFrontmatter,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import type { RecipeSystemInstructions } from "./agent.js";

export interface SystemPromptEvent {
  readonly systemPromptOptions: {
    skills?: readonly Skill[];
    customPrompt?: string;
    appendSystemPrompt?: string;
    contextFiles?: readonly unknown[];
  };
}

export interface SystemPromptLaunchState {
  readonly resolvedRecipe: {
    readonly resources: { readonly hasSystemPrompt: boolean };
  };
  readonly resolved: {
    readonly definition: {
      readonly systemInstructions?: RecipeSystemInstructions;
    };
    systemPromptOverride(base: string | undefined): string | undefined;
  };
}

/**
 * Give Pi the Recipe's prompt through its prompt options. Returning a prompt
 * from `before_agent_start` instead would force it, and a forced prompt drops
 * every prompt section, such as the codemode section an extension adds after
 * this handler runs. Root SYSTEM.md, or instructions in `replace` mode, take
 * the place of Pi's prompt and of the project instructions Pi found; `append`
 * instructions follow Pi's prompt; with neither, Pi's prompt is unchanged.
 */
export function applyRecipeSystemPrompt(
  event: SystemPromptEvent,
  launchState: SystemPromptLaunchState,
): void {
  const options = event.systemPromptOptions;
  const instructions = launchState.resolved.definition.systemInstructions;
  if (
    launchState.resolvedRecipe.resources.hasSystemPrompt ||
    instructions?.mode === "replace"
  ) {
    options.customPrompt = launchState.resolved.systemPromptOverride(undefined);
    options.appendSystemPrompt = "";
    options.contextFiles = [];
    return;
  }
  if (instructions)
    options.appendSystemPrompt = [
      options.appendSystemPrompt,
      instructions.content,
    ]
      .filter(Boolean)
      .join("\n\n");
}

/**
 * Load exactly the skills a Recipe run offers from their resolved paths: the
 * agent's selected Recipe and dependency skills and the `documents` tool's
 * skills. Nothing Pi discovered elsewhere (packages, user or project skill
 * folders, `--skill`) is read, and a skill elsewhere that shares a name with
 * one of these cannot shadow it.
 */
export function loadRecipeSkills(
  recipeDir: string,
  cwd: string,
  paths: readonly string[],
): Skill[] {
  if (paths.length === 0) return [];
  // The Recipe stands in for Pi's agent folder, as in embedded sessions.
  return loadSkills({
    cwd,
    agentDir: recipeDir,
    skillPaths: [...paths],
    includeDefaults: false,
  }).skills;
}

/**
 * Replace the skills Pi offers on a `before_agent_start` event with the
 * Recipe's. Pi renders both the forwarded prompt and the prompt sections from
 * these mutable options, so later readers see only the Recipe's skills.
 */
export function offerOnlyRecipeSkills(
  event: SystemPromptEvent,
  skills: readonly Skill[],
): void {
  event.systemPromptOptions.skills = [...skills];
}

export type RecipeSkillCommand =
  | { readonly kind: "expanded"; readonly text: string }
  | { readonly kind: "unknown"; readonly name: string };

/**
 * Resolve a `/skill:name args` prompt against the Recipe's skills, the way Pi
 * expands it. Returns undefined for any other prompt. A name that is not one
 * of the Recipe's skills is unknown, so Pi never expands a skill from
 * outside the Recipe.
 */
export function resolveRecipeSkillCommand(
  text: string,
  skills: readonly Skill[],
): RecipeSkillCommand | undefined {
  if (!text.startsWith("/skill:")) return undefined;
  const spaceIndex = text.indexOf(" ");
  const name = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
  const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
  const skill = skills.find((candidate) => candidate.name === name);
  if (!skill) return { kind: "unknown", name };
  const body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
  const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
  return { kind: "expanded", text: args ? `${block}\n\n${args}` : block };
}
