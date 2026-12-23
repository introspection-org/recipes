/**
 * Loads a Recipe for the Pi Roam plugin in `roam/` (alpha).
 *
 * The plugin reaches this through the package's name, not its own bundle:
 * Roam's plugin build refuses `import.meta.url`, and refuses importing a
 * Recipe's own tools. Roam loads it with `require()`, so nothing here or below
 * may use top-level await. Node caches a Recipe's tools, so an edited one needs
 * `pi-roam restart`.
 */
import { readFileSync } from "node:fs";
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
import { footerSkills } from "../skill-progress.js";

export {
  createIntrospectionOpenTool,
  introspectionOpenCliArgs,
} from "../introspection-open.js";
export { introspectionOpenIsPage } from "../open.js";
export { usageParts } from "../child/agent-completions.js";
export {
  advance,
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

/** A skill as the model's list shows it. */
function skillLine(path: string): string {
  const text = readFileSync(path, "utf8");
  const field = (name: string) =>
    text.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1] ?? "";
  return `- ${field("name")}: ${field("description")} (${path})`;
}

function select(source: string) {
  const [folder = "", name] = source.split("#");
  const recipe = resolveRecipe({ recipeDir: folder });
  const only =
    recipe.agents.size === 1 ? [...recipe.agents.values()][0] : undefined;
  const agent = !name && only ? only : recipe.selectAgent(name || "agent");
  const children = [...agent.subagents.keys()].map((child) =>
    recipe.selectAgent(child),
  );
  return { folder, agent, children };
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

/** `source` is a Recipe's folder, with `#name` after it to pick an agent; else its only one, or `agent`. */
export async function loadRecipe(source: string): Promise<LoadedRecipe> {
  const { agent, children } = select(source);
  const mcp = recipeMcp(source);
  const tools: ToolDefinition[] = [];
  const skipped = [...mcp.skipped];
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
    skills: agent.skillPaths.map(skillLine),
    subagents: new Map(
      children.map((child) => [
        child.name,
        {
          instructions: child.systemPromptOverride(""),
          skills: child.skillPaths.map(skillLine),
          tools: child.tools,
        },
      ]),
    ),
    steps: footerSkills(agent),
  };
}
