import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { introspectionCliError, loadRecipe } from "../src/roam/loader.js";

let folder: string | undefined;
afterEach(() => {
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

async function skillsWith(outline: string) {
  folder = mkdtempSync(join(tmpdir(), "roam-loader-"));
  cpSync(
    join(import.meta.dirname, "../src/roam/plugin/test/demo-recipe"),
    folder,
    {
      recursive: true,
    },
  );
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

it("loads a Recipe from a folder with a # in its path, with or without an agent", async () => {
  folder = mkdtempSync(join(tmpdir(), "roam-loader-#1-"));
  cpSync(
    join(import.meta.dirname, "../src/roam/plugin/test/demo-recipe"),
    folder,
    {
      recursive: true,
    },
  );
  expect((await loadRecipe(folder)).agent.name).toBe("agent");
  expect((await loadRecipe(`${folder}#reviewer`)).agent.name).toBe("reviewer");
});

it("tells a Recipe's agent from a folder named like it", async () => {
  folder = mkdtempSync(join(tmpdir(), "roam-loader-"));
  const recipe = join(folder, "demo");
  const named = `${recipe}#reviewer`;
  for (const copy of [recipe, named, `${named}#`, `${recipe}#1`]) {
    cpSync(
      join(import.meta.dirname, "../src/roam/plugin/test/demo-recipe"),
      copy,
      {
        recursive: true,
      },
    );
    writeFileSync(join(copy, "SYSTEM.md"), `In ${copy}.`);
  }
  const loaded = async (source: string) => {
    const { agent } = await loadRecipe(source);
    return [agent.name, agent.recipeDir];
  };
  expect(await loaded(named)).toEqual(["reviewer", recipe]);
  expect(await loaded(`${named}#`)).toEqual(["agent", named]);
  expect(await loaded(`${named}##`)).toEqual(["agent", `${named}#`]);
  expect(await loaded(`${named}##reviewer`)).toEqual(["reviewer", `${named}#`]);
  expect(await loaded(`${recipe}#1`)).toEqual(["agent", `${recipe}#1`]);
});

it("keeps links out of what a failed CLI run says", () => {
  expect(
    introspectionCliError(
      "Opening https://a.example/connect?state=once\nWaiting…\nError: timed out at https://a.example/x?state=once\n",
    ),
  ).toBe("timed out at <link>");
  expect(introspectionCliError("https://a.example/connect?state=once")).toBe(
    "<link>",
  );
});
