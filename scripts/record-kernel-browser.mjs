// Records test/recordings/kernel-browser.json: Kernel creating, reading and
// deleting a real browser, which lives for a few seconds in the key's account:
//   node --env-file=<file with KERNEL_API_KEY> scripts/record-kernel-browser.mjs
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

if (!process.env.KERNEL_API_KEY) throw new Error("Set KERNEL_API_KEY.");
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { outputFiles } = await build({
  entryPoints: [join(root, "test/helpers/kernel-browser-recorder.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const recorded = execFileSync("node", ["--input-type=module", "-"], {
  encoding: "utf8",
  input: outputFiles[0].text,
});
const file = join(root, "test/recordings/kernel-browser.json");
const exchanges = JSON.parse(recorded);
writeFileSync(file, `${JSON.stringify(exchanges, null, 2)}\n`);
console.log(`${exchanges.length} exchanges in ${file}`);
