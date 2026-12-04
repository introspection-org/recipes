/**
 * A package's `pi.agents` are `from:` bases a Recipe derives from as
 * `<package name>/<agent name>`, read from its direct `dependencies` and
 * `peerDependencies` as `pi.skills` is. A package agent is never an agent of
 * the Recipe: it is not selectable, not delegable, and a Recipe that does not
 * derive from one is unchanged.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { validateRecipeAgentDefinitions } from "../src/recipe/agent.js";
import { resolveRecipe } from "../src/recipe/resolve.js";

const CODE_REVIEW = "@introspection-ai/recipe-code-review";
const REVIEWER_BASE = `${CODE_REVIEW}/code-reviewer`;
/** The companion in this checkout, which a Recipe lists as a peer. */
const CODE_REVIEW_DIR = realpathSync(
  fileURLToPath(new URL("../packages/code-review", import.meta.url)),
);

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

interface FakePackage {
  name: string;
  /** `pi.agents`, or undefined for a package without it. */
  agents?: unknown;
  /** Files relative to the package. */
  files?: Record<string, string>;
  as?: "dependencies" | "peerDependencies" | "devDependencies" | "none";
}

/**
 * A Recipe with the code-review companion provided as a peer above it (as a
 * runtime image does), the fake packages installed in its own node_modules,
 * and the agent files given.
 */
function recipe(options: {
  agents: Record<string, string>;
  codeReview?: "peer" | "dependency" | "none";
  packages?: FakePackage[];
  missingPeer?: string;
}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "recipe-pkg-agents-")));
  scratchDirs.push(root);
  const recipeDir = join(root, "opt", "recipe");
  const blocks: Record<string, Record<string, string>> = {
    dependencies: {},
    peerDependencies: {},
    devDependencies: {},
  };
  const codeReview = options.codeReview ?? "peer";
  const link = join(root, "opt", "node_modules", ...CODE_REVIEW.split("/"));
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(CODE_REVIEW_DIR, link, "dir");
  if (codeReview === "peer") blocks.peerDependencies![CODE_REVIEW] = ">=0.1.0";
  if (codeReview === "dependency")
    blocks.dependencies![CODE_REVIEW] = ">=0.1.0";
  for (const pkg of options.packages ?? []) {
    const dir = join(recipeDir, "node_modules", ...pkg.name.split("/"));
    write(
      join(dir, "package.json"),
      JSON.stringify({
        name: pkg.name,
        version: "1.0.0",
        ...(pkg.agents === undefined ? {} : { pi: { agents: pkg.agents } }),
      }),
    );
    for (const [path, body] of Object.entries(pkg.files ?? {}))
      write(join(dir, path), body);
    const as = pkg.as ?? "dependencies";
    if (as !== "none") blocks[as]![pkg.name] = ">=1.0.0";
  }
  if (options.missingPeer)
    blocks.peerDependencies![options.missingPeer] = ">=1.0.0";
  write(
    join(recipeDir, "package.json"),
    JSON.stringify({
      name: "acme-coding",
      version: "0.1.0",
      ...blocks,
      pi: {},
    }),
  );
  for (const [name, body] of Object.entries(options.agents))
    write(join(recipeDir, "agents", `${name}.yaml`), body);
  return recipeDir;
}

const LEAD = [
  "name: agent",
  "ai:",
  "  model: anthropic/claude-sonnet-4-6",
  "tools: [read, bash, edit, write, grep, find, ls]",
  "skills: [code-review-lead]",
  "subagents: [reviewer]",
  "",
].join("\n");

const REVIEWER = [
  "name: reviewer",
  `from: "${REVIEWER_BASE}"`,
  "ai:",
  "  model: openai/gpt-5.5",
  "  thinking_level: high",
  "system_instructions:",
  "  mode: append",
  "  content: Also run acme's scanner.",
  "",
].join("\n");

const messages = (recipeDir: string) =>
  validateRecipeAgentDefinitions(recipeDir).map((finding) => finding.message);

describe("the code-reviewer agent the code-review companion ships", () => {
  it("is declared in pi.agents with no model, no write tools and the code-review skill", () => {
    const manifest = JSON.parse(
      readFileSync(join(CODE_REVIEW_DIR, "package.json"), "utf8"),
    ) as { name: string; pi: { agents: string[]; skills: string[] } };
    expect(manifest.name).toBe(CODE_REVIEW);
    expect(manifest.pi.agents).toEqual(["./agents/code-reviewer.yaml"]);
    const agent = parse(
      readFileSync(
        join(CODE_REVIEW_DIR, "agents", "code-reviewer.yaml"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(agent).toMatchObject({
      name: "code-reviewer",
      ai: { thinking_level: "medium" },
      tools: ["read", "bash", "grep", "find", "ls"],
      skills: ["code-review"],
      subagents: [],
      system_instructions: { mode: "append" },
    });
    expect(agent.ai).not.toHaveProperty("model");
  });

  it("is the base of a reviewer that sets its model and thinking level, and inherits the rest", () => {
    const recipeDir = recipe({ agents: { agent: LEAD, reviewer: REVIEWER } });
    expect(messages(recipeDir)).toEqual([]);
    const resolved = resolveRecipe({ recipeDir });
    const reviewer = resolved.selectAgent("reviewer");

    expect(reviewer.modelSpec).toBe("openai/gpt-5.5");
    expect(reviewer.thinkingLevel).toBe("high");
    expect(reviewer.tools).toEqual(["read", "bash", "grep", "find", "ls"]);
    expect(reviewer.skillPaths).toEqual([
      join(CODE_REVIEW_DIR, "skills", "code-review", "SKILL.md"),
    ]);
    expect(reviewer.subagents.size).toBe(0);
    expect(reviewer.definition.from).toBe(REVIEWER_BASE);
    expect(reviewer.definition.description).toMatch(/Reviews a change/);
    const prompt = reviewer.systemPromptOverride("BASE")!;
    expect(prompt.startsWith("BASE\n\n")).toBe(true);
    expect(prompt).toContain("code-review skill");
    expect(prompt.indexOf("code-review skill")).toBeLessThan(
      prompt.indexOf("Also run acme's scanner."),
    );

    const lead = resolved.selectAgent();
    expect([...lead.subagents.keys()]).toEqual(["reviewer"]);
    expect(lead.skillPaths).toEqual([
      join(CODE_REVIEW_DIR, "skills", "code-review-lead", "SKILL.md"),
    ]);
  });

  it("works from a dependency as from a peer", () => {
    const recipeDir = recipe({
      codeReview: "dependency",
      agents: { agent: LEAD, reviewer: REVIEWER },
    });
    expect(resolveRecipe({ recipeDir }).selectAgent("reviewer").modelSpec).toBe(
      "openai/gpt-5.5",
    );
  });

  it("lets a reviewer replace the base's skills, keeping code-review", () => {
    const recipeDir = recipe({
      agents: {
        agent: LEAD,
        reviewer: REVIEWER + "skills: [code-review, acme-standards]\n",
      },
    });
    write(
      join(recipeDir, "skills", "acme-standards", "SKILL.md"),
      "---\nname: acme-standards\ndescription: acme's standards\n---\n",
    );
    write(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "acme-coding",
        version: "0.1.0",
        peerDependencies: { [CODE_REVIEW]: ">=0.1.0" },
        pi: { skills: ["./skills"] },
      }),
    );
    expect(
      resolveRecipe({ recipeDir })
        .selectAgent("reviewer")
        .skillPaths.map((path) => path.split("/").at(-2)),
    ).toEqual(["code-review", "acme-standards"]);
  });

  it("adds no agent to a Recipe that does not derive from it", () => {
    const recipeDir = recipe({
      agents: {
        agent: LEAD.replace("subagents: [reviewer]\n", ""),
      },
    });
    const resolved = resolveRecipe({ recipeDir });
    expect([...resolved.agents.keys()]).toEqual(["agent"]);
    expect(resolved.selectAgent().subagents.size).toBe(0);
  });

  it("is never selectable or delegable itself", () => {
    const recipeDir = recipe({ agents: { agent: LEAD, reviewer: REVIEWER } });
    const resolved = resolveRecipe({ recipeDir });
    expect([...resolved.agents.keys()].sort()).toEqual(["agent", "reviewer"]);
    for (const name of ["code-reviewer", REVIEWER_BASE])
      expect(() => resolved.selectAgent(name)).toThrow("was not found");

    for (const subagent of ["code-reviewer", REVIEWER_BASE]) {
      const delegating = recipe({
        agents: {
          agent: LEAD.replace(
            "subagents: [reviewer]",
            `subagents: ["${subagent}"]`,
          ),
        },
      });
      expect(() => resolveRecipe({ recipeDir: delegating })).toThrow(
        `references missing subagent "${subagent}"`,
      );
    }
  });
});

describe("from: <package>/<agent>", () => {
  it("requires the deriving agent to set ai.model, saying why", () => {
    const recipeDir = recipe({
      agents: {
        agent: LEAD,
        reviewer: `name: reviewer\nfrom: "${REVIEWER_BASE}"\n`,
      },
    });
    expect(messages(recipeDir)).toEqual([
      `Recipe agent "reviewer" must set ai.model: its base "${REVIEWER_BASE}" leaves the model to the agent that derives from it`,
    ]);
    expect(() => resolveRecipe({ recipeDir })).toThrow("must set ai.model");
  });

  it("refuses an agent the package does not declare", () => {
    const recipeDir = recipe({
      agents: {
        reviewer: REVIEWER.replace("code-reviewer", "security-reviewer"),
      },
    });
    expect(messages(recipeDir)).toEqual([
      `Recipe agent "reviewer" inherits from "${CODE_REVIEW}/security-reviewer", but ${CODE_REVIEW} declares no agent "security-reviewer" in package.json#pi.agents`,
    ]);
  });

  it("refuses a package that is not a dependency or peer, even when it is installed", () => {
    // Installed above the Recipe, but not declared.
    const recipeDir = recipe({
      codeReview: "none",
      agents: { reviewer: REVIEWER },
    });
    expect(messages(recipeDir)).toEqual([
      `Recipe agent "reviewer" inherits from "${REVIEWER_BASE}", but ${CODE_REVIEW} is not in the Recipe's dependencies or peerDependencies`,
    ]);
    const devOnly = recipe({
      agents: {
        reviewer:
          'name: reviewer\nfrom: "@acme/agents/base"\nai:\n  model: openai/gpt-5.5\n',
      },
      packages: [
        {
          name: "@acme/agents",
          agents: ["agents"],
          files: { "agents/base.yaml": "name: base\n" },
          as: "devDependencies",
        },
      ],
    });
    expect(messages(devOnly)).toEqual([
      `Recipe agent "reviewer" inherits from "@acme/agents/base", but @acme/agents is not in the Recipe's dependencies or peerDependencies`,
    ]);
  });

  it("refuses a declared package that is not installed", () => {
    const recipeDir = recipe({
      agents: {
        reviewer:
          'name: reviewer\nfrom: "@acme/agents/base"\nai:\n  model: openai/gpt-5.5\n',
      },
      missingPeer: "@acme/agents",
    });
    expect(messages(recipeDir)).toEqual([
      `Recipe agent "reviewer" inherits from "@acme/agents/base", but @acme/agents is not installed`,
    ]);
  });

  it("reads only an explicit pi.agents, never a package's agents folder", () => {
    const recipeDir = recipe({
      agents: {
        reviewer:
          'name: reviewer\nfrom: "acme-agents/base"\nai:\n  model: openai/gpt-5.5\n',
      },
      packages: [
        { name: "acme-agents", files: { "agents/base.yaml": "name: base\n" } },
      ],
    });
    expect(messages(recipeDir)).toEqual([
      `Recipe agent "reviewer" inherits from "acme-agents/base", but acme-agents declares no package.json#pi.agents`,
    ]);
  });

  it("refuses a pi.agents path outside the package", () => {
    const recipeDir = recipe({
      agents: {
        reviewer:
          'name: reviewer\nfrom: "acme-agents/base"\nai:\n  model: openai/gpt-5.5\n',
      },
      packages: [{ name: "acme-agents", agents: ["../../agents"] }],
    });
    expect(messages(recipeDir)).toEqual([
      expect.stringMatching(
        /^Recipe agent "reviewer" inherits from "acme-agents\/base", but Dependency acme-agents/,
      ),
    ]);
  });

  it("resolves a package agent's own from: inside its package, then across packages", () => {
    const recipeDir = recipe({
      agents: {
        agent:
          'name: agent\nfrom: "@acme/top/top"\nai:\n  model: openai/gpt-5.5\n',
      },
      packages: [
        {
          name: "@acme/top",
          agents: ["./agents"],
          files: {
            "agents/top.yaml": "name: top\nfrom: middle\n",
            "agents/middle.yaml": 'name: middle\nfrom: "@acme/bottom/bottom"\n',
          },
        },
        {
          name: "@acme/bottom",
          agents: ["./agents/bottom.yaml"],
          files: {
            "agents/bottom.yaml":
              "name: bottom\ntools: [read]\nsystem_instructions:\n  content: bottom\n",
          },
        },
      ],
    });
    expect(messages(recipeDir)).toEqual([]);
    const agent = resolveRecipe({ recipeDir }).selectAgent();
    expect(agent.tools).toEqual(["read"]);
    expect(agent.systemPromptOverride(undefined)).toBe("bottom");
    expect([...resolveRecipe({ recipeDir }).agents.keys()]).toEqual(["agent"]);
  });

  it("refuses a cycle across packages", () => {
    const recipeDir = recipe({
      agents: {
        agent: 'name: agent\nfrom: "@acme/a/a"\nai:\n  model: openai/gpt-5.5\n',
      },
      packages: [
        {
          name: "@acme/a",
          agents: ["agents"],
          files: { "agents/a.yaml": 'name: a\nfrom: "@acme/b/b"\n' },
        },
        {
          name: "@acme/b",
          agents: ["agents"],
          files: { "agents/b.yaml": 'name: b\nfrom: "@acme/a/a"\n' },
        },
      ],
    });
    expect(messages(recipeDir)).toContainEqual(
      'Recipe agent "@acme/b/b" has cyclic from chain: agent -> @acme/a/a -> @acme/b/b -> @acme/a/a',
    );
    expect(() => resolveRecipe({ recipeDir })).toThrow("cyclic from chain");
  });

  it("refuses a broken edge deep in a package chain", () => {
    const nested = (
      topFrom: string,
      bottom: Partial<FakePackage> | undefined,
      missingPeer?: string,
    ) =>
      recipe({
        agents: {
          agent:
            'name: agent\nfrom: "@acme/top/top"\nai:\n  model: openai/gpt-5.5\n',
        },
        packages: [
          {
            name: "@acme/top",
            agents: ["agents"],
            files: { "agents/top.yaml": `name: top\nfrom: "${topFrom}"\n` },
          },
          ...(bottom
            ? [
                {
                  name: "@acme/bottom",
                  agents: ["agents"],
                  files: { "agents/bottom.yaml": "name: bottom\n" },
                  ...bottom,
                },
              ]
            : []),
        ],
        missingPeer,
      });
    expect(messages(nested("middle", {}))).toEqual([
      'Recipe agent "@acme/top/top" inherits from "@acme/top/middle", but @acme/top declares no agent "middle" in package.json#pi.agents',
    ]);
    expect(messages(nested("@acme/bottom/missing", {}))).toEqual([
      'Recipe agent "@acme/top/top" inherits from "@acme/bottom/missing", but @acme/bottom declares no agent "missing" in package.json#pi.agents',
    ]);
    expect(messages(nested("@acme/bottom/bottom", { as: "none" }))).toEqual([
      `Recipe agent "@acme/top/top" inherits from "@acme/bottom/bottom", but @acme/bottom is not in the Recipe's dependencies or peerDependencies`,
    ]);
    const uninstalled = nested(
      "@acme/bottom/bottom",
      undefined,
      "@acme/bottom",
    );
    expect(messages(uninstalled)).toEqual([
      'Recipe agent "@acme/top/top" inherits from "@acme/bottom/bottom", but @acme/bottom is not installed',
    ]);
    expect(() => resolveRecipe({ recipeDir: uninstalled })).toThrow(
      "@acme/bottom is not installed",
    );
  });

  it("refuses two package agent files that declare the same name", () => {
    const recipeDir = recipe({
      agents: {
        agent:
          'name: agent\nfrom: "@acme/agents/base"\nai:\n  model: openai/gpt-5.5\n',
      },
      packages: [
        {
          name: "@acme/agents",
          agents: ["agents"],
          files: {
            "agents/base.yaml": "name: base\n",
            "agents/copy.yaml": "name: base\ntools: [read]\n",
          },
        },
      ],
    });
    expect(messages(recipeDir)).toEqual([
      'Recipe agent name "@acme/agents/base" is declared by multiple files',
    ]);
  });

  it("refuses a package base whose defer or eager names a tool it does not select", () => {
    for (const key of ["eager", "defer"]) {
      const base = `name: base\ntools:\n  mode: tools\n  include: [read]\n  ${key}: [mail]\n`;
      const recipeDir = recipe({
        agents: {
          agent:
            'name: agent\nfrom: "@acme/agents/base"\nai:\n  model: openai/gpt-5.5\n',
        },
        packages: [
          {
            name: "@acme/agents",
            agents: ["agents"],
            files: { "agents/base.yaml": base },
          },
        ],
      });
      expect(messages(recipeDir), key).toEqual([
        'Recipe agent "agent": tools: defer and eager name tool(s) include does not select: mail',
      ]);
    }
  });

  it("refuses a malformed reference", () => {
    for (const from of ["@acme/Agents/base", "acme/Base", "@acme/agents/"]) {
      const recipeDir = recipe({
        agents: {
          reviewer: `name: reviewer\nfrom: "${from}"\nai:\n  model: openai/gpt-5.5\n`,
        },
      });
      expect(messages(recipeDir), from).toEqual([
        expect.stringContaining(
          "from must name a package agent as <package name>/<agent name>",
        ),
      ]);
    }
  });
});
