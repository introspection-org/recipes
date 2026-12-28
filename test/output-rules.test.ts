import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { outputRuleFor } from "../src/recipe/output-rules.js";
import {
  readPiPackageManifest,
  validatePiPackageManifest,
} from "../src/recipe/package.js";

const cases = JSON.parse(
  readFileSync(
    new URL("./fixtures/output-rules.json", import.meta.url),
    "utf8",
  ),
) as Array<{ outputs: unknown; valid: boolean }>;

describe("pi.outputs", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "output-rules-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function read(outputs: unknown) {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "acme", version: "1.0.0", pi: { outputs } }),
    );
    const manifest = readPiPackageManifest(dir);
    const codes = validatePiPackageManifest(manifest).findings.map(
      (finding) => finding.code,
    );
    return { manifest, codes };
  }

  // recipe-check reads the same cases.
  it.each(cases)("validates $outputs as $valid", ({ outputs, valid }) => {
    const { manifest, codes } = read(outputs);
    expect(codes).not.toContain("pi.unknown_key");
    expect(codes.includes("pi.outputs_invalid")).toBe(!valid);
    expect(manifest.outputs).toEqual(valid ? outputs : undefined);
  });

  it("is absent when undeclared", () => {
    const { manifest, codes } = read(undefined);
    expect(manifest).not.toHaveProperty("outputs");
    expect(codes).not.toContain("pi.outputs_invalid");
  });
});

describe("outputRuleFor", () => {
  const keep = { match: "scratch/keep.txt", ignore: false };
  const scratch = { match: "scratch/**", ignore: true };
  const reviewer = { agent: "reviewer", match: "*.md", ttlSeconds: 60 };
  const markdown = { match: "*.md", mimeType: "text/markdown" };
  const outputs = { rules: [keep, scratch, reviewer, markdown] };

  it("applies the first matching rule for the agent", () => {
    expect(outputRuleFor(outputs, "agent", "scratch/keep.txt")).toBe(keep);
    expect(outputRuleFor(outputs, "agent", "scratch/a/b.txt")).toBe(scratch);
    expect(outputRuleFor(outputs, "agent", "report.md")).toBe(markdown);
    expect(outputRuleFor(outputs, "reviewer", "report.md")).toBe(reviewer);
    expect(outputRuleFor(outputs, "agent", "docs/report.md")).toBeUndefined();
    expect(outputRuleFor(undefined, "agent", "report.md")).toBeUndefined();
  });

  it("leaves dot paths to rules that name them", () => {
    const every = { rules: [{ ignore: true }] };
    expect(outputRuleFor(every, "agent", "a/b.txt")).toBe(every.rules[0]);
    expect(
      outputRuleFor(every, "agent", ".tool-outputs/1.txt"),
    ).toBeUndefined();
    const named = { rules: [{ match: ".cache/**", ignore: true }] };
    expect(outputRuleFor(named, "agent", ".cache/1.txt")).toBe(named.rules[0]);
  });
});
