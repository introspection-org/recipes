import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { BrowserAgentRecordingChunk } from "./index.js";

/**
 * Where a session keeps its browser recordings: `recordings/` in its working
 * directory unless the host names another. Undefined unless the host allows
 * recording: the Recipe alone cannot decide to write what pages showed.
 */
export function browserRecordingsDir(
  env: NodeJS.ProcessEnv,
  cwd: string,
): string | undefined {
  if (env.INTROSPECTION_TASK_BROWSER_RECORDING?.trim() !== "true")
    return undefined;
  return resolve(
    cwd,
    env.INTROSPECTION_RUNTIME_RECORDINGS_DIR?.trim() || "recordings",
  );
}

/**
 * Writes one chunk as `<browser session>/<seq>-<started>-<ended>.jsonl.gz`,
 * times in epoch milliseconds. A file under that name is always whole.
 */
export async function writeRecordingChunk(
  dir: string,
  browserSession: string,
  chunk: BrowserAgentRecordingChunk,
): Promise<void> {
  const folder = join(dir, browserSession);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // The folder can be in someone's repository, and holds what pages showed.
  await writeFile(join(folder, ".gitignore"), "*\n");
  const seq = String(chunk.seq).padStart(6, "0");
  const path = join(
    folder,
    `${seq}-${chunk.started_at}-${chunk.ended_at}.jsonl.gz`,
  );
  await writeFile(`${path}.tmp`, chunk.data, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}
