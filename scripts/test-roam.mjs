#!/usr/bin/env node
// Runs src/roam/plugin/test against the packed package, installed as Pi Roam installs a
// plugin: what a person gets, so a file or dependency the package forgets fails
// here. It cannot run from the checkout: Roam's plugin build does not follow
// pnpm's links to its own files. Arguments go to `node --test`.
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const { devDependencies } = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);
const dir = mkdtempSync(join(tmpdir(), "recipes-roam-"));
const packageDir = join(dir, "package");
const run = (cwd, command, ...args) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
// Roam's own flags, but for the companion packages: a release raises their
// versions before they are published.
const install = [
  "install",
  "--omit=dev",
  "--omit=optional",
  "--legacy-peer-deps",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
];
let status = 1;
try {
  run(
    root,
    "pnpm",
    "pack",
    "--config.ignore-scripts=true",
    "--pack-destination",
    dir,
  );
  const tarball = readdirSync(dir).find((name) => name.endsWith(".tgz"));
  run(dir, "tar", "-xzf", tarball);
  run(packageDir, "npm", ...install);

  const roam = "@earendil-works/pi-roam";
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: { [roam]: devDependencies[roam] },
      // 0.1.4 breaks bold text in Roam 1.11.0.
      overrides: { "marked-cjk-friendly": "0.1.3" },
    }),
  );
  // Roam's own optional packages include its build's native binary.
  run(dir, "npm", ...install.filter((flag) => flag !== "--omit=optional"));

  const tests = join(packageDir, "src/roam/plugin/test");
  mkdirSync(tests, { recursive: true });
  cpSync(join(root, "src/roam/plugin/test"), tests, { recursive: true });
  const files = readdirSync(tests)
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => join(tests, name));
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      `${roam}/v1/testing/register`,
      "--test",
      "--test-timeout=60000",
      ...process.argv.slice(2),
      ...files,
    ],
    { cwd: dir, stdio: "inherit" },
  );
  status = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
