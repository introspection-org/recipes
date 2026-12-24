// Records test/recordings/browser-task.json: the provider starting, reading and
// archiving a real browser task. Only an agent can start one, so this runs in
// the sandbox of a chat open on a local stack, whose Recipe has a browser:
//   node scripts/record-browser-task.mjs
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const docker = (args, input) =>
  execFileSync("docker", args, { encoding: "utf8", input });

const sandbox = docker(["ps", "-q"])
  .split("\n")
  .filter(Boolean)
  .find((id) =>
    JSON.parse(docker(["inspect", id]))[0].Config.Env.includes(
      "INTROSPECTION_TASK_BROWSER_ON_DEMAND=true",
    ),
  );
if (!sandbox)
  throw new Error(
    "No sandbox that can start a browser is running; open a chat with an agent that has one, and send it a message.",
  );

const { outputFiles } = await build({
  entryPoints: [join(root, "test/helpers/browser-task-recorder.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const recorded = docker(
  ["exec", "-i", sandbox, "node", "--input-type=module", "-"],
  outputFiles[0].text,
);
const file = join(root, "test/recordings/browser-task.json");
const exchanges = JSON.parse(recorded);
writeFileSync(file, `${JSON.stringify(exchanges, null, 2)}\n`);
console.log(`${exchanges.length} exchanges in ${file}`);
