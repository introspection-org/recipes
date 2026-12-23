// Loads a Recipe with our published package, outside the plugin's bundle: Roam's plugin build refuses the
// package's `import.meta.url`, and refuses importing a Recipe's own tools. Node caches both, so an edited
// Recipe tool needs `pi-roam restart`.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// Roam loads this file with `require()`, so no top-level await. `skill-progress` and `agent-completions` have no
// public export yet, so they are reached beside the main entry.
const require = createRequire(import.meta.url);
const dist = (file) =>
  require(
    new URL(file, import.meta.resolve("@introspection-ai/recipes")).pathname,
  );
const { resolveRecipe } = dist("recipe/resolve.js");
export const { advance, elapsed, footerSkills, stepState, wholeSkillRead } =
  dist("skill-progress.js");
export const { usageParts } = dist("child/agent-completions.js");

/** `source` is a Recipe's folder, with `#name` after it to pick an agent; else its only one, or `agent`. */
export async function loadRecipe(source) {
  const [folder, name] = source.split("#");
  const recipe = resolveRecipe({ recipeDir: folder });
  const agent =
    name || recipe.agents.size !== 1
      ? recipe.selectAgent(name || "agent")
      : [...recipe.agents.values()][0];
  const tools = [];
  const skipped = [];
  for (const path of agent.extensionPaths) {
    // The one call a tool without a UI needs. The rest are taken and reported, so they don't stop the tools.
    const pi = new Proxy(
      {},
      {
        get:
          (_, call) =>
          (...args) => {
            if (call === "registerTool") tools.push(args[0]);
            else
              skipped.push(
                `${path}: pi.${String(call)}(${typeof args[0] === "string" ? args[0] : ""})`,
              );
          },
      },
    );
    try {
      await (await import(pathToFileURL(path).href)).default(pi);
    } catch (error) {
      skipped.push(`${path}: ${error.message}`);
    }
  }
  const listed = tools.filter(
    ({ name }) => agent.tools.includes(name) && name !== "ask_user_question",
  );
  const here = new Set([
    "read",
    "bash",
    "edit",
    "write",
    "ask_user_question",
    "show_artifact",
    "review_artifacts",
    ...listed.map(({ name }) => name),
  ]);
  skipped.push(...agent.tools.filter((name) => !here.has(name)));
  const skills = agent.skillPaths.map((path) => {
    const text = readFileSync(path, "utf8");
    const field = (name) =>
      text.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1] ?? "";
    return `- ${field("name")}: ${field("description")} (${path})`;
  });
  return { agent, tools: listed, skipped, skills, steps: footerSkills(agent) };
}
