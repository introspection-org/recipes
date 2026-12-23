import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { loadRecipe } from "../src/roam/loader.js";

let folder: string;
afterEach(() => rmSync(folder, { recursive: true, force: true }));

async function skillsWith(outline: string) {
  folder = mkdtempSync(join(tmpdir(), "roam-loader-"));
  cpSync(join(import.meta.dirname, "../roam/test/demo-recipe"), folder, {
    recursive: true,
  });
  writeFileSync(
    join(folder, "skills/build-outline/SKILL.md"),
    `---\nname: build-outline\n${outline}\n---\n\n# Outline\n`,
  );
  return (await loadRecipe(folder)).skills.map((line) =>
    line.replace(/ \(.*\)$/, ""),
  );
}
const draft =
  "- build-draft: Write the brief and have it reviewed. The second step.";

it.each([
  ["folded", "description: >-\n  Plan the brief:\n  the first step."],
  ["literal", "description: |\n  Plan the brief:\n  the first step."],
  ["quoted", 'description: "Plan the brief: the first step."'],
])("lists a skill's %s description", async (_, outline) => {
  expect(await skillsWith(outline)).toEqual([
    draft,
    "- build-outline: Plan the brief: the first step.",
  ]);
});

it("leaves out a skill the model may not start itself", async () => {
  expect(
    await skillsWith("description: Plan.\ndisable-model-invocation: true"),
  ).toEqual([draft]);
});
