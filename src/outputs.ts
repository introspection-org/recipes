import { join, resolve } from "node:path";

/** The variable a runtime sets to name the outputs folder it persists and restores. */
export const OUTPUTS_DIR_ENV = "INTROSPECTION_RUNTIME_OUTPUTS_DIR";

/** The agent's outputs folder: the runtime's when it names one, else `outputs/` under `cwd`. */
export function outputsDir(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const named = env[OUTPUTS_DIR_ENV];
  return named ? resolve(cwd, named) : join(resolve(cwd), "outputs");
}
