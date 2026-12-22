import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  packageResourcePaths,
  readPiPackageManifest,
  validatePiPackageManifest,
} from "../src/recipe/package.js";
import { resolveRecipe } from "../src/recipe/resolve.js";
import { footerSkills } from "../src/skill-progress.js";
import { SLACK_RECIPE_CHANNEL_PACKAGE } from "./helpers/recipe-connectors.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "recipe-format-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "agents"), { recursive: true });
  mkdirSync(join(root, "skills", "research"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "complete-agent",
      version: "1.0.0",
      description: "A complete portable Pi agent",
      pi: {
        agents: ["agents/*.yaml"],
        skills: ["skills/**/SKILL.md"],
      },
    }),
  );
  writeFileSync(
    join(root, "agents", "agent.yaml"),
    [
      "name: agent",
      "model:",
      "  name: anthropic/claude-sonnet-4-5",
      "  thinking_level: high",
      "tools: [read]",
      "skills: [research]",
      "system_instructions:",
      "  mode: append",
      "  content: Produce a sourced answer.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "skills", "research", "SKILL.md"),
    "---\nname: research\ndescription: Research with sources.\n---\n",
  );
  return root;
}

describe("Recipe Format", () => {
  it("names the footer by the agent's brand, else the package's, else none", () => {
    const recipeDir = fixture();
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    const agent = readFileSync(join(recipeDir, "agents", "agent.yaml"), "utf8");
    const brands = () => {
      const recipe = resolveRecipe({ recipeDir });
      return Object.fromEntries(
        [...recipe.agents].map(([name, resolved]) => [
          name,
          footerSkills(resolved).brand,
        ]),
      );
    };
    expect(brands()).toEqual({ agent: undefined });

    pkg.pi.brand = "  Acme Travel ";
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));
    expect(readPiPackageManifest(recipeDir).brand).toBe("Acme Travel");
    writeFileSync(
      join(recipeDir, "agents", "support.yaml"),
      "name: support\nfrom: agent\nbrand: Acme Support\n",
    );
    writeFileSync(
      join(recipeDir, "agents", "escalation.yaml"),
      "name: escalation\nfrom: support\n",
    );
    expect(brands()).toEqual({
      agent: "Acme Travel",
      support: "Acme Support",
      escalation: "Acme Support",
    });
    expect(
      resolveRecipe({ recipeDir }).agents.get("support")?.definition
        .declaredFields,
    ).toContain("brand");

    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      `${agent}brand: "${"x".repeat(33)}"\n`,
    );
    expect(() => resolveRecipe({ recipeDir })).toThrow(
      /brand must be a non-empty string of at most 32 characters/,
    );
  });

  it.each(["", "   ", 7, "x".repeat(33), "Acme\nTravel"])(
    "rejects pi.brand %j",
    (brand) => {
      const recipeDir = fixture();
      const pkg = JSON.parse(
        readFileSync(join(recipeDir, "package.json"), "utf8"),
      );
      pkg.pi.brand = brand;
      writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));
      const manifest = readPiPackageManifest(recipeDir);
      expect(manifest.brand).toBeUndefined();
      expect(validatePiPackageManifest(manifest).findings).toEqual([
        expect.objectContaining({ code: "pi.brand_invalid" }),
      ]);
    },
  );

  it.each([true, false, "true", 1, null])(
    "validates requireReply %s",
    (requireReply) => {
      const recipeDir = fixture();
      const pkg = JSON.parse(
        readFileSync(join(recipeDir, "package.json"), "utf8"),
      );
      pkg.pi.channels = [{ provider: "slack", requireReply }];
      pkg.dependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "0.1.0" };
      writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));
      const manifest = readPiPackageManifest(recipeDir);
      expect(validatePiPackageManifest(manifest).valid).toBe(
        typeof requireReply === "boolean",
      );
      if (typeof requireReply === "boolean")
        expect(manifest.channels?.[0]?.requireReply).toBe(requireReply);
    },
  );
  it.each([
    { commands: ["read", "reply"], valid: true },
    { commands: [], valid: true },
    { commands: ["read", "read"], valid: false },
    { commands: [""], valid: false },
    { commands: "read", valid: false },
    { commands: [42], valid: false },
  ])(
    "validates connector command allowlist $commands",
    ({ commands, valid }) => {
      const recipeDir = fixture();
      const pkg = JSON.parse(
        readFileSync(join(recipeDir, "package.json"), "utf8"),
      );
      pkg.pi.channels = [{ provider: "slack", commands }];
      pkg.dependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "0.1.0" };
      writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));
      const manifest = readPiPackageManifest(recipeDir);
      expect(validatePiPackageManifest(manifest).valid).toBe(valid);
      if (valid) expect(manifest.channels?.[0]?.commands).toEqual(commands);
    },
  );

  it("reads a declarative Slack connector", () => {
    const recipeDir = fixture();
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    pkg.pi.channels = [{ provider: "slack" }];
    pkg.dependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "0.1.0" };
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));

    const manifest = readPiPackageManifest(recipeDir);
    expect(manifest.channels).toEqual([{ provider: "slack" }]);
    expect(validatePiPackageManifest(manifest)).toEqual({
      valid: true,
      findings: [],
    });
  });

  it("rejects connector-wide tool configuration", () => {
    const recipeDir = fixture();
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    pkg.pi.channels = [
      {
        provider: "slack",
        tools: { include: ["slack_origin"] },
      },
    ];
    pkg.dependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "0.1.0" };
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));

    expect(
      validatePiPackageManifest(readPiPackageManifest(recipeDir)).findings,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message:
            "package.json#pi.channels[0] contains unknown field(s): tools",
        }),
      ]),
    );
  });

  it.each([
    ["defer", true],
    ["require", true],
    ["later", false],
  ])("reads an MCP server's discovery %s (valid: %s)", (discovery, valid) => {
    const recipeDir = fixture();
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    pkg.pi.mcp = {
      servers: [
        {
          id: "contacts",
          required: true,
          discovery,
          tools: { include: ["*"] },
        },
      ],
    };
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));

    const manifest = readPiPackageManifest(recipeDir);
    const findings = validatePiPackageManifest(manifest).findings.map(
      (finding) => finding.message,
    );
    if (valid) {
      expect(findings).not.toContainEqual(expect.stringContaining("discovery"));
    } else {
      expect(findings).toContain(
        'package.json#pi.mcp.servers[0].discovery must be "require" or "defer"',
      );
    }
    expect(manifest.mcp?.servers[0]?.discovery).toBe(
      discovery === "defer" ? "defer" : undefined,
    );
  });

  it("derives the connector package from the provider", () => {
    const recipeDir = fixture();
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    pkg.pi.channels = [{ provider: "discord" }];
    pkg.dependencies = {
      "@introspection-ai/recipe-channel-discord": "0.1.0",
    };
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));

    const report = validatePiPackageManifest(readPiPackageManifest(recipeDir));
    expect(report).toEqual({ valid: true, findings: [] });
  });

  it("leaves connector tool enforcement to the loaded connector package", () => {
    const recipeDir = fixture();
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    pkg.pi.channels = [{ provider: "slack" }];
    pkg.dependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "0.1.0" };
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "model:",
        "  name: anthropic/claude-sonnet-4-5",
        "tools: [channel_read, channel_reply]",
        "",
      ].join("\n"),
    );

    expect(resolveRecipe({ recipeDir }).agents.get("agent")?.tools).toEqual([
      "channel_read",
      "channel_reply",
    ]);
  });

  it("does not reserve unrecognized tools that share the Slack prefix", () => {
    const recipeDir = fixture();
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "model:",
        "  name: anthropic/claude-sonnet-4-5",
        "tools: [slack_custom_report]",
        "",
      ].join("\n"),
    );

    expect(resolveRecipe({ recipeDir }).agents.get("agent")?.tools).toEqual([
      "slack_custom_report",
    ]);
  });

  function channelReport(
    provider: string,
    edit: (pkg: Record<string, unknown>) => void = () => {},
  ) {
    const recipeDir = fixture();
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    pkg.pi.channels = [{ provider }];
    edit(pkg);
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));
    return validatePiPackageManifest(readPiPackageManifest(recipeDir));
  }

  it("lets a Recipe omit the Slack package, which the host supplies by default", () => {
    expect(channelReport("slack").findings).toEqual([]);
  });

  it("accepts a channel package as a peer the platform provides, warning when a standard platform does not", () => {
    const slack = channelReport("slack", (pkg) => {
      pkg.peerDependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: ">=0.6.0" };
    });
    expect(slack.findings).toEqual([]);
    const teams = channelReport("teams", (pkg) => {
      pkg.peerDependencies = {
        "@introspection-ai/recipe-channel-teams": ">=0.1.0",
      };
    });
    expect(teams.valid).toBe(true);
    expect(teams.findings).toEqual([
      expect.objectContaining({
        code: "package.peer_not_provided_by_default",
        severity: "warning",
      }),
    ]);
  });

  it("rejects a peer without a version range, and a listed dependency without a version", () => {
    const peer = channelReport("slack", (pkg) => {
      pkg.peerDependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "" };
    });
    expect(peer.findings.map((finding) => finding.code)).toEqual([
      "package.peer_version_missing",
    ]);
    const versionless = channelReport("slack", (pkg) => {
      pkg.dependencies = { [SLACK_RECIPE_CHANNEL_PACKAGE]: "" };
    });
    expect(versionless.valid).toBe(false);
  });

  it("requires the package of a channel the host does not supply", () => {
    const report = channelReport("teams");

    expect(report.valid).toBe(false);
    expect(report.findings.map((finding) => finding.message)).toContain(
      "package.json#pi.channels provider 'teams' requires dependency '@introspection-ai/recipe-channel-teams'",
    );
  });

  it("allows an extension-owned tool search name", () => {
    const recipeDir = fixture();
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "model:",
        "  name: anthropic/claude-sonnet-4-5",
        "tools: [tool_search]",
        "",
      ].join("\n"),
    );

    expect(resolveRecipe({ recipeDir }).agents.get("agent")?.tools).toEqual([
      "tool_search",
    ]);
  });

  it("resolves a Recipe's root Python project and its runtime overrides", () => {
    const recipeDir = fixture();
    writeFileSync(
      join(recipeDir, "pyproject.toml"),
      "[project]\nname='controls'\n",
    );
    writeFileSync(join(recipeDir, "uv.lock"), "version = 1\n");
    const pkg = JSON.parse(
      readFileSync(join(recipeDir, "package.json"), "utf8"),
    );
    pkg.pi.runtime = {
      python: {
        version: ">=3.12,<3.15",
        imports: ["pandas", "openpyxl"],
      },
    };
    writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));

    const manifest = readPiPackageManifest(recipeDir);
    expect(manifest.runtime?.python).toMatchObject({
      version: ">=3.12,<3.15",
      imports: ["pandas", "openpyxl"],
    });
    expect(validatePiPackageManifest(manifest).findings).toEqual([]);
  });

  it("rejects a Recipe's pi.runtime.python.project or lockfile", () => {
    for (const python of [
      { project: "python", lockfile: "python/uv.lock" },
      { project: "." },
      { lockfile: "uv.lock" },
    ]) {
      const recipeDir = fixture();
      mkdirSync(join(recipeDir, "python"), { recursive: true });
      for (const dir of [recipeDir, join(recipeDir, "python")]) {
        writeFileSync(join(dir, "pyproject.toml"), "[project]\nname='c'\n");
        writeFileSync(join(dir, "uv.lock"), "version = 1\n");
      }
      const pkg = JSON.parse(
        readFileSync(join(recipeDir, "package.json"), "utf8"),
      );
      pkg.pi.runtime = { python };
      writeFileSync(join(recipeDir, "package.json"), JSON.stringify(pkg));

      const report = validatePiPackageManifest(
        readPiPackageManifest(recipeDir),
      );
      expect(report.valid).toBe(false);
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          code: "runtime.python_project_removed",
          message:
            "pi.runtime.python.project is no longer supported: move pyproject.toml and uv.lock to the Recipe root and remove project/lockfile",
        }),
      );
    }
  });

  it("rejects pi.runtime.system as an unknown runtime field, as the Rust checker does", () => {
    const fixtures = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "fixtures", "format-conformance.json"),
        "utf8",
      ),
    ) as Array<{ name: string; valid: boolean; files: Record<string, string> }>;
    const conformance = fixtures.find(
      (entry) => entry.name === "pi.runtime.system is an unknown runtime field",
    );
    expect(conformance?.valid).toBe(false);
    const recipeDir = mkdtempSync(
      join(tmpdir(), "recipe-format-runtime-system-"),
    );
    cleanups.push(() => rmSync(recipeDir, { recursive: true, force: true }));
    for (const [path, content] of Object.entries(conformance!.files)) {
      mkdirSync(join(recipeDir, path, ".."), { recursive: true });
      writeFileSync(join(recipeDir, path), content);
    }

    const report = validatePiPackageManifest(readPiPackageManifest(recipeDir));

    expect(report.valid).toBe(false);
    expect(report.findings.map((item) => item.message)).toContain(
      "package.json#pi.runtime contains unknown field 'system'",
    );
  });

  it("scopes resource globs and skips installed dependency trees", () => {
    const recipeDir = mkdtempSync(join(tmpdir(), "recipe-format-globs-"));
    cleanups.push(() => rmSync(recipeDir, { recursive: true, force: true }));
    mkdirSync(join(recipeDir, "agents"), { recursive: true });
    mkdirSync(join(recipeDir, "skills", "research"), { recursive: true });
    mkdirSync(join(recipeDir, "skills", "research", "node_modules", "decoy"), {
      recursive: true,
    });
    mkdirSync(join(recipeDir, "node_modules", "decoy", "skills"), {
      recursive: true,
    });
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "scoped-globs",
        pi: {
          agents: ["agents/*.yaml"],
          skills: ["skills/**/SKILL.md"],
        },
      }),
    );
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      "name: agent\nmodel:\n  name: anthropic/claude-sonnet-4-5\n",
    );
    writeFileSync(
      join(recipeDir, "skills", "research", "SKILL.md"),
      "---\nname: research\n---\n",
    );
    writeFileSync(
      join(
        recipeDir,
        "skills",
        "research",
        "node_modules",
        "decoy",
        "SKILL.md",
      ),
      "decoy\n",
    );
    writeFileSync(
      join(recipeDir, "node_modules", "decoy", "skills", "SKILL.md"),
      "decoy\n",
    );

    const manifest = readPiPackageManifest(recipeDir);
    expect(packageResourcePaths(manifest, "skills")).toEqual([
      join(recipeDir, "skills", "research", "SKILL.md"),
    ]);
  });

  it("keeps root-anchored resource globs package-wide", () => {
    const recipeDir = mkdtempSync(join(tmpdir(), "recipe-format-root-glob-"));
    cleanups.push(() => rmSync(recipeDir, { recursive: true, force: true }));
    mkdirSync(join(recipeDir, "agents"), { recursive: true });
    mkdirSync(join(recipeDir, "nested"), { recursive: true });
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "root-glob",
        pi: {
          agents: ["agents/*.yaml"],
          prompts: ["**/*.md"],
        },
      }),
    );
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      "name: agent\nmodel:\n  name: anthropic/claude-sonnet-4-5\n",
    );
    writeFileSync(join(recipeDir, "nested", "review.md"), "Review\n");

    const manifest = readPiPackageManifest(recipeDir);
    expect(packageResourcePaths(manifest, "prompts")).toEqual([
      join(recipeDir, "nested", "review.md"),
    ]);
  });

  it("accepts an empty pi manifest with conventional resources and a minimal agent", () => {
    const recipeDir = mkdtempSync(join(tmpdir(), "recipe-format-minimal-"));
    cleanups.push(() => rmSync(recipeDir, { recursive: true, force: true }));
    mkdirSync(join(recipeDir, "agents"), { recursive: true });
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({ name: "minimal-agent", version: "1.0.0", pi: {} }),
    );
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      "name: agent\nmodel:\n  name: anthropic/claude-sonnet-4-5\n",
    );

    const manifest = readPiPackageManifest(recipeDir);
    expect(packageResourcePaths(manifest, "agents")).toEqual([
      join(recipeDir, "agents"),
    ]);
    expect(resolveRecipe({ recipeDir }).selectAgent()).toMatchObject({
      name: "agent",
      modelSpec: "anthropic/claude-sonnet-4-5",
      tools: [],
    });
  });

  it("rejects a Recipe with no agent definitions", () => {
    const recipeDir = mkdtempSync(join(tmpdir(), "recipe-format-empty-"));
    cleanups.push(() => rmSync(recipeDir, { recursive: true, force: true }));
    mkdirSync(join(recipeDir, "agents"), { recursive: true });
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({ name: "empty-agent", version: "1.0.0", pi: {} }),
    );

    expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
      'Recipe "empty-agent" does not define any agents',
    );
  });

  it("distinguishes omitted resource conventions from explicit empty arrays", () => {
    const recipeDir = mkdtempSync(
      join(tmpdir(), "recipe-format-explicit-empty-"),
    );
    cleanups.push(() => rmSync(recipeDir, { recursive: true, force: true }));
    mkdirSync(join(recipeDir, "agents"), { recursive: true });
    mkdirSync(join(recipeDir, "skills", "ambient"), { recursive: true });
    mkdirSync(join(recipeDir, "prompts"), { recursive: true });
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      "name: agent\nmodel:\n  name: anthropic/claude-sonnet-4-5\n",
    );
    writeFileSync(
      join(recipeDir, "skills", "ambient", "SKILL.md"),
      "---\nname: ambient\n---\n",
    );
    writeFileSync(join(recipeDir, "prompts", "ambient.md"), "ambient\n");
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "explicit-empty",
        pi: {
          skills: [],
          prompts: [],
        },
      }),
    );

    const resolved = resolveRecipe({ recipeDir }).selectAgent();
    expect(resolved.skillPaths).toEqual([]);
    expect(resolved.promptPaths).toEqual([]);

    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "explicit-empty",
        pi: { agents: [] },
      }),
    );
    expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
      'Recipe "explicit-empty" does not define any agents',
    );
  });

  it("rejects malformed manifest resource shapes in direct resolution", () => {
    const recipeDir = fixture();
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "malformed-resources",
        pi: { agents: "agents/*.yaml" },
      }),
    );

    expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
      "package.json#pi.agents must be an array of non-empty strings",
    );
  });

  it("rejects unmatched explicitly declared extension patterns", () => {
    const recipeDir = fixture();
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "missing-extension",
        pi: {
          agents: ["agents/*.yaml"],
          extensions: ["extensions/policy-*.ts"],
        },
      }),
    );

    expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
      "declares extensions glob with no matches",
    );
  });

  it("reads and resolves a complete Recipe from ordinary source", () => {
    const recipeDir = fixture();
    const manifest = readPiPackageManifest(recipeDir);

    expect(validatePiPackageManifest(manifest)).toEqual({
      valid: true,
      findings: [],
    });
    expect(packageResourcePaths(manifest, "skills")).toEqual([
      join(recipeDir, "skills", "research", "SKILL.md"),
    ]);

    const recipe = resolveRecipe({ recipeDir }).selectAgent();
    expect(recipe.name).toBe("agent");
    expect(recipe.modelSpec).toBe("anthropic/claude-sonnet-4-5");
    expect(recipe.tools).toEqual(["read"]);
    expect(recipe.skillPaths).toEqual([
      join(recipeDir, "skills", "research", "SKILL.md"),
    ]);
  });

  it("rejects resources that escape the package", () => {
    const recipeDir = fixture();
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "escaping-agent",
        pi: { agents: ["../agents/*.yaml"] },
      }),
    );

    expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
      /outside the package/,
    );
  });

  it("rejects traversal glob roots before scanning", () => {
    const recipeDir = fixture();
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "escaping-agent",
        pi: { agents: ["../../**/*.yaml"] },
      }),
    );

    expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
      /resource glob resolves outside the package/,
    );
  });

  it("resolves the package extension closure deterministically", () => {
    const recipeDir = fixture();
    mkdirSync(join(recipeDir, "extensions"), { recursive: true });
    writeFileSync(
      join(recipeDir, "extensions", "first.ts"),
      "export default () => {};\n",
    );
    writeFileSync(
      join(recipeDir, "extensions", "second.ts"),
      "export default () => {};\n",
    );
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "complete-agent",
        pi: {
          agents: ["agents/*.yaml"],
          extensions: ["extensions/second.ts", "extensions/first.ts"],
        },
      }),
    );

    expect(resolveRecipe({ recipeDir }).selectAgent().extensionPaths).toEqual([
      join(recipeDir, "extensions", "second.ts"),
      join(recipeDir, "extensions", "first.ts"),
    ]);

    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "complete-agent",
        pi: {
          agents: ["agents/*.yaml"],
          extensions: ["extensions/*.ts"],
        },
      }),
    );
    expect(resolveRecipe({ recipeDir }).selectAgent().extensionPaths).toEqual([
      join(recipeDir, "extensions", "first.ts"),
      join(recipeDir, "extensions", "second.ts"),
    ]);
  });

  it("expands declared extension directories with shallow Pi semantics", () => {
    const recipeDir = fixture();
    mkdirSync(join(recipeDir, "extensions", "nested"), { recursive: true });
    mkdirSync(join(recipeDir, "extensions", "without-index"), {
      recursive: true,
    });
    writeFileSync(
      join(recipeDir, "extensions", "z-last.ts"),
      "export default () => {};\n",
    );
    writeFileSync(
      join(recipeDir, "extensions", "a-first.js"),
      "export default () => {};\n",
    );
    writeFileSync(
      join(recipeDir, "extensions", "nested", "index.ts"),
      "export default () => {};\n",
    );
    writeFileSync(
      join(recipeDir, "extensions", "without-index", "ignored.ts"),
      "export default () => {};\n",
    );
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "complete-agent",
        pi: {
          agents: ["agents/*.yaml"],
          extensions: ["extensions"],
        },
      }),
    );

    expect(resolveRecipe({ recipeDir }).selectAgent().extensionPaths).toEqual([
      join(recipeDir, "extensions", "a-first.js"),
      join(recipeDir, "extensions", "nested", "index.ts"),
      join(recipeDir, "extensions", "z-last.ts"),
    ]);

    writeFileSync(
      join(recipeDir, "extensions", "index.js"),
      "export default () => {};\n",
    );
    writeFileSync(
      join(recipeDir, "extensions", "index.ts"),
      "export default () => {};\n",
    );
    expect(resolveRecipe({ recipeDir }).selectAgent().extensionPaths).toEqual([
      join(recipeDir, "extensions", "index.ts"),
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "rejects extension symlinks that execute outside the package",
    () => {
      const recipeDir = fixture();
      const outside = join(
        recipeDir,
        "..",
        `${basename(recipeDir)}-outside.ts`,
      );
      writeFileSync(outside, "export default () => {};\n");
      cleanups.push(() => rmSync(outside, { force: true }));
      mkdirSync(join(recipeDir, "extensions"), { recursive: true });
      symlinkSync(outside, join(recipeDir, "extensions", "outside.ts"));
      writeFileSync(
        join(recipeDir, "package.json"),
        JSON.stringify({
          name: "complete-agent",
          pi: {
            agents: ["agents/*.yaml"],
            extensions: ["extensions/outside.ts"],
          },
        }),
      );

      expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
        "Recipe extensions resource resolves outside the package",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects SYSTEM.md symlinks that resolve outside the package",
    () => {
      const recipeDir = fixture();
      const outside = join(
        recipeDir,
        "..",
        `${basename(recipeDir)}-outside-system.md`,
      );
      writeFileSync(outside, "outside prompt\n");
      cleanups.push(() => rmSync(outside, { force: true }));
      symlinkSync(outside, join(recipeDir, "SYSTEM.md"));

      expect(() => resolveRecipe({ recipeDir }).selectAgent()).toThrow(
        "Recipe SYSTEM.md resolves outside the package",
      );
    },
  );
});

describe("npm package boundary", () => {
  it("keeps the root API to resolution and session construction", async () => {
    const api = await import("../src/index.js");
    expect(Object.keys(api).sort()).toEqual([
      "RecipeCredentialError",
      "RecipeMcpEnvironmentInUseError",
      "RecipeModelError",
      "RecipeModelTransportError",
      "RecipeResolutionError",
      "createAgentSession",
      "resolveRecipe",
    ]);
  });

  it("ships a library and Pi extension without a standalone CLI or server", () => {
    const root = join(import.meta.dirname, "..");
    const pkg = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as {
      name: string;
      description: string;
      bin?: unknown;
      exports: Record<string, unknown>;
      files: string[];
    };

    expect(pkg.name).toBe("@introspection-ai/recipes");
    expect(pkg.description).toBe(
      "The open format for vertical agents, built on Pi.",
    );
    expect(pkg.bin).toBeUndefined();
    expect(pkg.exports).not.toHaveProperty("./serve");
    expect(pkg.exports).not.toHaveProperty("./agui");
    expect(pkg.exports).not.toHaveProperty("./tracing");
    expect(pkg.exports).toHaveProperty("./session");
    expect(pkg.exports).toHaveProperty("./extensions");
    expect(pkg.exports["./session"]).toMatchObject({
      import: "./dist/api/session.js",
    });
    expect(pkg.exports["./extensions"]).toMatchObject({
      import: "./dist/api/extensions.js",
    });
    expect(pkg.exports["./mcp"]).toMatchObject({
      import: "./dist/api/mcp.js",
    });
    expect(pkg.exports).not.toHaveProperty("./run");
    expect(pkg.exports).toHaveProperty("./test-utils");
    expect(existsSync(join(root, "src", "cli.ts"))).toBe(false);
    expect(existsSync(join(root, "src", "serve.ts"))).toBe(false);
    // Internal snapshot bridge used by `pi --recipe`; it is not exposed in
    // package.json#bin and therefore does not restore a Recipes CLI.
    expect(
      existsSync(join(root, "packages", "recipe-check", "src", "main.rs")),
    ).toBe(true);
    // Python bindings share the source repository and release train but are
    // published separately; they never enter the npm package boundary.
    expect(existsSync(join(root, "packages", "recipe-check-python"))).toBe(
      true,
    );
    expect(pkg.files.some((path) => path.startsWith("packages/"))).toBe(false);
    expect(existsSync(join(root, "harbor"))).toBe(false);
    expect(existsSync(join(root, "docs", "recipe-evals.md"))).toBe(false);
  });
});

describe("release train isolation", () => {
  it("keeps the checker's commits out of the npm train's changelog", () => {
    const root = join(import.meta.dirname, "..");
    const read = (file: string) =>
      JSON.parse(readFileSync(join(root, file), "utf8")) as {
        packages: Record<string, { "exclude-paths"?: string[] }>;
      };
    const excluded =
      read("release-please-config.json").packages["."]?.["exclude-paths"] ?? [];
    for (const path of Object.keys(
      read("release-please-checker-config.json").packages,
    ))
      expect(excluded).toContain(path);
    // Release Please skips a commit for a package only when every file it
    // touches is under an excluded directory; an exclude path matches only as
    // a `path/` prefix, so a root file such as AGENTS.md cannot be excluded
    // (CommitExclude.isRelevant).
    const releasesNpm = (files: string[]) =>
      files.some(
        (file) => !excluded.some((path) => file.startsWith(`${path}/`)),
      );
    // A checker change stays on the checker train.
    expect(
      releasesNpm([
        "packages/recipe-check-python/python/introspection_recipe_check/_api.py",
        "packages/recipe-check/src/lib.rs",
      ]),
    ).toBe(false);
    // The published docs release npm, alone or with code.
    expect(releasesNpm(["docs/recipe-format.md"])).toBe(true);
    expect(
      releasesNpm([
        "docs/agent-composition.md",
        "src/agents.ts",
        "test/session.test.ts",
      ]),
    ).toBe(true);
  });

  it("uses distinct release-please labels for root and checker trains", () => {
    const root = join(import.meta.dirname, "..");
    const rootConfig = JSON.parse(
      readFileSync(join(root, "release-please-config.json"), "utf8"),
    ) as {
      label?: string;
      "release-label"?: string;
      "group-pull-request-title-pattern"?: string;
      packages?: Record<string, { "initial-version"?: string }>;
    };
    const checkerConfig = JSON.parse(
      readFileSync(join(root, "release-please-checker-config.json"), "utf8"),
    ) as {
      label?: string;
      "release-label"?: string;
      "group-pull-request-title-pattern"?: string;
    };

    expect(rootConfig).toMatchObject({
      label: "autorelease: pending-root",
      "release-label": "autorelease: tagged-root",
      "group-pull-request-title-pattern":
        "chore(${branch}): release ${version}",
      packages: {
        "packages/channels/slack": {
          "initial-version": "0.1.0",
        },
      },
    });
    expect(checkerConfig).toMatchObject({
      label: "autorelease: pending-checker",
      "release-label": "autorelease: tagged-checker",
      // linked-versions emits this shared title without a version. The same
      // pattern must parse the merged PR so release-please can create tags.
      "group-pull-request-title-pattern":
        "chore(${branch}): release introspection-recipe-check libraries",
    });
  });

  it("does not record a false Slack release version", () => {
    const root = join(import.meta.dirname, "..");
    const manifest = JSON.parse(
      readFileSync(join(root, ".release-please-manifest.json"), "utf8"),
    ) as Record<string, string>;
    const slackPackage = JSON.parse(
      readFileSync(
        join(root, "packages", "channels", "slack", "package.json"),
        "utf8",
      ),
    ) as { version: string };
    const releasedVersion = manifest["packages/channels/slack"];

    expect(releasedVersion).not.toBe("0.0.0");
    if (releasedVersion !== undefined) {
      expect(releasedVersion).toBe(slackPackage.version);
    }
  });

  it("releases and publishes every adapter package on the npm train", () => {
    const root = join(import.meta.dirname, "..");
    const config = JSON.parse(
      readFileSync(join(root, "release-please-config.json"), "utf8"),
    ) as {
      packages: Record<
        string,
        {
          "package-name"?: string;
          "include-component-in-tag"?: boolean;
          "initial-version"?: string;
        }
      >;
    };
    const manifest = JSON.parse(
      readFileSync(join(root, ".release-please-manifest.json"), "utf8"),
    ) as Record<string, string>;
    const workflow = readFileSync(
      join(root, ".github", "workflows", "release-please.yml"),
      "utf8",
    );
    const releasePlan = readFileSync(
      join(root, "scripts", "release-plan.mjs"),
      "utf8",
    );
    const adapters = [
      ...["channels", "documents", "productivity"].flatMap((group) =>
        readdirSync(join(root, "packages", group)).map(
          (name) => `packages/${group}/${name}`,
        ),
      ),
      "packages/search",
      "packages/issues",
      "packages/signature",
    ];
    expect(adapters).toEqual(
      expect.arrayContaining([
        "packages/channels/slack",
        "packages/documents/docx",
        "packages/documents/pdf",
        "packages/productivity/google",
        "packages/productivity/microsoft",
      ]),
    );
    for (const path of adapters) {
      const pkg = JSON.parse(
        readFileSync(join(root, path, "package.json"), "utf8"),
      ) as { name: string; version: string };
      expect(config.packages[path]).toMatchObject({
        "package-name": pkg.name,
        "include-component-in-tag": true,
        "initial-version": "0.1.0",
      });
      // A manifest version is a real release, so it is absent until the first one.
      if (manifest[path] !== undefined)
        expect(manifest[path]).toBe(pkg.version);
      // The release plan decides whether it is published.
      expect(releasePlan).toContain(`"${path}"`);
      expect(workflow).toContain(`channel_dirs+=("${path}")`);
    }
  });

  it("fails visibly when a merged root release PR remains pending", () => {
    const root = join(import.meta.dirname, "..");
    const workflow = readFileSync(
      join(root, ".github", "workflows", "release-please.yml"),
      "utf8",
    );

    expect(workflow).toContain("name: Verify root release state");
    expect(workflow).toContain('.name == "autorelease: pending-root"');
    expect(workflow).toContain("Merged root release PRs remain untagged");
  });

  it("fails visibly when a merged checker release PR remains pending", () => {
    const root = join(import.meta.dirname, "..");
    const workflow = readFileSync(
      join(root, ".github", "workflows", "release-please.yml"),
      "utf8",
    );

    expect(workflow).toContain("name: Verify checker release state");
    expect(workflow).toContain('.name == "autorelease: pending-checker"');
    expect(workflow).toContain("Merged checker release PRs remain untagged");
  });

  it("publishes npm packages publicly without a redundant access mutation", () => {
    const root = join(import.meta.dirname, "..");
    const workflow = readFileSync(
      join(root, ".github", "workflows", "release-please.yml"),
      "utf8",
    );

    expect(workflow).toContain("pnpm publish --access public");
    expect(workflow).not.toContain("npm access set status=public");
  });

  it("publishes to the final tag, because OIDC cannot move one afterwards", () => {
    const root = join(import.meta.dirname, "..");
    const workflow = readFileSync(
      join(root, ".github", "workflows", "release-please.yml"),
      "utf8",
    );

    // Trusted publishing authenticates `npm publish` alone. Staging a release
    // under a temporary tag and promoting it needs a stored token, which 403'd
    // on every release for five releases and left `latest` behind.
    expect(workflow).toContain('--tag "$root_tag"');
    expect(workflow).toContain('--tag "$channel_tag"');
    expect(workflow).not.toContain("staging_tag");
    // The string survives inside assert_tagged's hint; what must not survive
    // is a dist-tag the release actually runs.
    expect(workflow).not.toMatch(/^\s*npm dist-tag/m);
    expect(workflow).not.toContain("NPM_PROMOTION_TOKEN");
    expect(workflow).not.toMatch(/export NODE_AUTH_TOKEN/);
    // A republish is refused, so a rerun cannot move the tag by publishing again.
    expect(workflow).toContain("assert_tagged");
  });
});
