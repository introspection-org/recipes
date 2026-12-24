/**
 * Loads a Recipe for the Pi Roam plugin in `plugin/` (alpha).
 *
 * The plugin reaches this through the package's name, not its own bundle:
 * Roam's plugin build refuses `import.meta.url`, and refuses importing a
 * Recipe's own tools. Roam loads it with `require()`, so nothing here or below
 * may use top-level await. Node caches a Recipe's tools, so an edited one needs
 * `pi-roam restart`.
 */
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { relative } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  endpointBindings,
  type McpSessionServer,
  resolveMcpSessionServers,
} from "../mcp/index.js";
import {
  mcpSelectionAllowsTool,
  resolveAgentMcpSelections,
} from "../mcp/policy.js";
import type { RecipeMcpToolSelection } from "../recipe/package.js";
import { type ResolvedRecipeAgent, resolveRecipe } from "../recipe/resolve.js";
import { skillFrontmatter, skillName } from "../recipe/skills.js";
import {
  expandWithoutArguments,
  fillSuggestion,
  readRecipeSuggestions,
} from "../recipe/suggestions.js";
import { footerSkills } from "../skill-progress.js";

export {
  createIntrospectionOpenTool,
  introspectionCliError,
  introspectionOpenCliArgs,
} from "../introspection-open.js";
export { introspectionOpenIsPage } from "../open.js";
export { usageParts } from "../child/agent-completions.js";
export {
  advance,
  DEFAULT_BRAND,
  elapsed,
  positionOf,
  SKILL_READ_TOOLS,
  stepState,
  wholeSkillRead,
} from "../skill-progress.js";

/** Tools the plugin has of its own, or Roam does. */
const BUILT_IN = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "ask_user_question",
  "show_artifact",
  "review_artifacts",
  "introspection_open",
];

export interface RecipeMcp {
  /** The servers any of the Recipe's agents may use, by id. */
  servers: ReadonlyMap<string, { url: string }>;
  /** What each agent may use, by agent name. */
  agents: ReadonlyMap<string, readonly McpSessionServer[]>;
  /** Servers an agent lists that Roam cannot connect, and why. */
  skipped: string[];
}

export interface LoadedRecipe {
  mcp: RecipeMcp;
  agent: ResolvedRecipeAgent;
  tools: ToolDefinition[];
  /** The tools only its subagents list, which the agent itself must not get. */
  subagentTools: ToolDefinition[];
  /** Extensions and tools the plugin cannot run. */
  skipped: string[];
  skills: string[];
  /** Each subagent by name: its whole instructions, `SYSTEM.md` included, its skills and its tools. */
  subagents: ReadonlyMap<
    string,
    { instructions?: string; skills: string[]; tools: readonly string[] }
  >;
  steps: ReturnType<typeof footerSkills>;
}

/** The skills as the model's list shows them, without those Pi hides from it. */
function skillLines(paths: readonly string[], folder: string): string[] {
  return paths.flatMap((path) => {
    const { description, ...rest } = skillFrontmatter(path);
    if (rest["disable-model-invocation"] === true) return [];
    const about =
      typeof description === "string"
        ? description.trim().replace(/\s+/g, " ")
        : "";
    return [`- ${skillName(path, folder)}: ${about} (${path})`];
  });
}

/** Whether `folder` is a Recipe with an agent of that name. */
function hasAgent(folder: string, name: string): boolean {
  try {
    return resolveRecipe({ recipeDir: folder }).agents.has(name);
  } catch {
    return false;
  }
}

/**
 * `folder` or `folder#agent`. A folder's own path may hold a `#`: it is read as
 * an agent's only where there is one. A `#` at the end always says there is none.
 */
function split(source: string): { folder: string; name: string } {
  const at = source.lastIndexOf("#");
  if (at < 0) return { folder: source, name: "" };
  const folder = source.slice(0, at);
  const name = source.slice(at + 1);
  return name && existsSync(source) && !hasAgent(folder, name)
    ? { folder: source, name: "" }
    : { folder, name };
}

function select(source: string) {
  const { folder, name } = split(source);
  const recipe = resolveRecipe({ recipeDir: folder });
  const only =
    recipe.agents.size === 1 ? [...recipe.agents.values()][0] : undefined;
  const agent = !name && only ? only : recipe.selectAgent(name || "agent");
  const children = [...agent.subagents.keys()].map((child) =>
    recipe.selectAgent(child),
  );
  return { folder, agent, children };
}

/** The prompts the Recipe at `source` suggests a conversation starts with. */
export function recipePrompts(
  source: string,
): { name: string; title: string; text: string }[] {
  const { agent } = select(source);
  // Swedish writes a date as YYYY-MM-DD.
  const today = new Date().toLocaleDateString("sv");
  return readRecipeSuggestions(agent.promptPaths, { agent: agent.name }).map(
    ({ name, description, text }) => ({
      name,
      title: description || `/${name}`,
      text: fillSuggestion(expandWithoutArguments(text), { today }),
    }),
  );
}

export type RecipeAbout = {
  agent: string;
  description: string;
  skills: { name: string; description: string }[];
  prompts: string[];
  subagents: { name: string; description: string }[];
  tools: string[];
  servers: string[];
  /** The MCP servers Roam cannot connect, and why. */
  skipped: string[];
  /** The extensions that check the agent's tool calls, which Roam does not run. */
  unchecked: string[];
};

/** An extension that handles `tool_call`, read from its text, so one that asks for it another way is missed. */
const CHECKS_TOOL_CALLS = /\.on\(\s*["'`]tool_call["'`]/;

/** What the Recipe at `source` is, without running any of its code. */
export function aboutRecipe(source: string): RecipeAbout {
  const { folder, agent, children } = select(source);
  const mcp = recipeMcp(source);
  const line = (text: unknown) =>
    typeof text === "string" ? text.trim().replace(/\s+/g, " ") : "";
  return {
    agent: agent.name,
    description: line(agent.definition.description),
    skills: agent.skillPaths.map((path) => ({
      name: skillName(path, folder),
      description: line(skillFrontmatter(path).description),
    })),
    prompts: recipePrompts(source).map(({ title }) => title),
    subagents: children.map(({ name, definition }) => ({
      name,
      description: line(definition.description),
    })),
    tools: [...agent.tools],
    servers: [...mcp.servers.keys()],
    skipped: mcp.skipped,
    unchecked: agent.extensionPaths
      .filter((path) => CHECKS_TOOL_CALLS.test(readFileSync(path, "utf8")))
      .map((path) => relative(agent.recipeDir, path)),
  };
}

/** The MCP servers of the Recipe at `source`, without running any of its code. */
export function recipeMcp(source: string): RecipeMcp {
  const { folder, agent, children } = select(source);
  const servers = new Map<string, { url: string }>();
  const agents = new Map<string, McpSessionServer[]>();
  const skipped = new Set<string>();
  // Roam reaches a server by its address alone, and signs in to it itself.
  const unsupported = new Set(
    endpointBindings(process.env, folder)
      .filter(
        ({ rawHeaders, localOAuth }) =>
          Object.keys(rawHeaders).length > 0 || localOAuth?.oauthClientId,
      )
      .map(({ id }) => id),
  );
  for (const { name, manifest, mcp } of [agent, ...children]) {
    const wanted = resolveAgentMcpSelections(mcp);
    let found: McpSessionServer[] = [];
    try {
      found = resolveMcpSessionServers({
        cwd: folder,
        manifest,
        agentMcp: wanted,
      }).servers;
    } catch (error) {
      skipped.add(error instanceof Error ? error.message : String(error));
    }
    const usable = found.filter(
      ({ id }) => !unsupported.has(id) && !mcp?.servers[id]?.behind,
    );
    agents.set(name, usable);
    for (const { id, base_url } of usable) servers.set(id, { url: base_url });
    for (const { serverId } of wanted) {
      if (usable.some(({ id }) => id === serverId)) continue;
      skipped.add(
        unsupported.has(serverId)
          ? `MCP server ${serverId}: it needs headers or its own OAuth client, which Roam does not take`
          : mcp?.servers[serverId]?.behind
            ? `MCP server ${serverId}: it is behind a tool`
            : `MCP server ${serverId}: it has no address`,
      );
    }
  }
  return { servers, agents, skipped: [...skipped] };
}

/** Whether both the package and the agent allow the tool Roam calls `name`; `nameOf` gives Roam's name for a server's own. */
export function mcpAllows(
  server: McpSessionServer,
  name: string,
  nameOf: (tool: string) => string,
): boolean {
  const named = (selectors: readonly string[] | undefined) =>
    selectors?.map((it) => (it.trim() === "*" ? it : nameOf(it.trim())));
  const allows = ({ include, exclude }: RecipeMcpToolSelection) =>
    mcpSelectionAllowsTool(
      { include: named(include), exclude: named(exclude) },
      name,
    );
  return allows(server.package_tools) && server.agent_tools.some(allows);
}

/** What a Recipe may import without installing it, because its host has it. */
const HOST_PACKAGE =
  /^(?:typebox|@sinclair\/typebox|@introspection-ai\/recipes)(?=\/|$)/;
let hostPackages: ReturnType<typeof registerHooks> | undefined;

/** Lets a Recipe import the host's packages, as Pi in the terminal does. Its own copy wins. */
function provideHostPackages(): void {
  hostPackages ??= registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (!HOST_PACKAGE.test(specifier)) throw error;
        return next(specifier.replace(/^@sinclair\//, ""), {
          ...context,
          parentURL: import.meta.url,
        });
      }
    },
  });
}

/** `source` is a Recipe's folder, with `#name` after it to pick an agent; else its only one, or `agent`. */
export async function loadRecipe(source: string): Promise<LoadedRecipe> {
  const { agent, children } = select(source);
  const mcp = recipeMcp(source);
  const tools: ToolDefinition[] = [];
  const skipped = [...mcp.skipped];
  provideHostPackages();
  for (const path of agent.extensionPaths) {
    // The one call a tool without a UI needs. The rest are taken and reported,
    // so they don't stop the tools.
    const pi = new Proxy({} as ExtensionAPI, {
      get:
        (_, call) =>
        (...args: unknown[]) => {
          if (call === "registerTool") tools.push(args[0] as ToolDefinition);
          else
            skipped.push(
              `${path}: pi.${String(call)}(${typeof args[0] === "string" ? args[0] : ""})`,
            );
        },
    });
    try {
      const extension = (await import(pathToFileURL(path).href)) as {
        default: (pi: ExtensionAPI) => unknown;
      };
      await extension.default(pi);
    } catch (error) {
      skipped.push(
        `${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const own = new Set(agent.tools);
  const theirs = new Set(children.flatMap((child) => child.tools));
  const offered = tools.filter(({ name }) => !BUILT_IN.includes(name));
  const here = new Set([...BUILT_IN, ...offered.map(({ name }) => name)]);
  skipped.push(
    ...[...new Set([...own, ...theirs])].filter((name) => !here.has(name)),
  );
  return {
    mcp,
    agent,
    tools: offered.filter(({ name }) => own.has(name)),
    subagentTools: offered.filter(
      ({ name }) => !own.has(name) && theirs.has(name),
    ),
    skipped,
    skills: skillLines(agent.skillPaths, agent.recipeDir),
    subagents: new Map(
      children.map((child) => [
        child.name,
        {
          instructions: child.systemPromptOverride(""),
          skills: skillLines(child.skillPaths, child.recipeDir),
          tools: child.tools,
        },
      ]),
    ),
    steps: footerSkills(agent),
  };
}
