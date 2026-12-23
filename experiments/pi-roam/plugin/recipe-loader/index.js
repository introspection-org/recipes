// Loads a Recipe with our published package, outside the plugin's bundle: Roam's plugin build refuses the
// package's `import.meta.url`, and refuses importing a Recipe's own tools. Node caches both, so an edited
// Recipe tool needs `pi-roam restart`.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Roam loads this file with `require()`, so no top-level await. `skill-progress` has no public export yet, so it
// is reached beside the main entry.
const require = createRequire(import.meta.url);
const dist = (file) => require(new URL(file, import.meta.resolve("@introspection-ai/recipes")).pathname);
const { resolveRecipe } = dist("recipe/resolve.js");
export const { advance, footerSkills, stepState, wholeSkillRead } = dist("skill-progress.js");

export async function loadRecipe(folder) {
  const recipe = resolveRecipe({ recipeDir: folder });
  const agent = recipe.agents.size === 1 ? [...recipe.agents.values()][0] : recipe.selectAgent("agent");
  const tools = [];
  const skipped = [];
  const pi = { registerTool: (tool) => void tools.push(tool) };
  for (const path of agent.extensionPaths) {
    try {
      await (await import(pathToFileURL(path).href)).default(pi);
    } catch (error) {
      skipped.push(`${path}: ${error.message}`);
    }
  }
  const listed = tools.filter(({ name }) => agent.tools.includes(name) && name !== "ask_user_question");
  const here = new Set(["read", "bash", "edit", "write", "ask_user_question", ...listed.map(({ name }) => name)]);
  skipped.push(...agent.tools.filter((name) => !here.has(name)));
  const skills = agent.skillPaths.map((path) => {
    const text = readFileSync(path, "utf8");
    const field = (name) => text.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1] ?? "";
    return `- ${field("name")}: ${field("description")} (${path})`;
  });
  return { agent, tools: listed, skipped, skills, steps: footerSkills(agent) };
}
