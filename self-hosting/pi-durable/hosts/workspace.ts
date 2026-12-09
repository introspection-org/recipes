/**
 * A shell and files for the model on the Vercel host, chosen by `WORKSPACE`.
 * Both run Pi's own `read`, `write`, `edit` and `bash` on a workspace of the
 * session's, never on the Function's disk, processes or environment:
 *
 * - `virtual`: just-bash on a virtual filesystem whose files are in the
 *   session's log. No VM to pay for, but no network and no real binaries.
 * - `sandbox`: a Vercel Sandbox VM with the session's files on a Drive. A
 *   full Linux shell, booted at the first call that needs it, so a session
 *   that never runs a command costs nothing more.
 */
import {
  CodingTools,
  sandboxEnv,
  virtualEnv,
} from "durable-harness/pi-durable";
import type { AgentHost } from "../agent/agent";

/** Where a sandbox may connect: package registries and GitHub. The VM holds no credential either way. */
const SANDBOX_ALLOW = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
];

export interface WorkspaceEnv {
  WORKSPACE?: string;
  /** VM time a session may use over its life, in seconds. */
  SANDBOX_VM_SECONDS?: string;
  /** Comma-separated hosts a sandbox may reach, in place of the default list. */
  SANDBOX_ALLOW?: string;
}

export function workspaceFrom(env: WorkspaceEnv): AgentHost["workspace"] {
  switch (env.WORKSPACE ?? "") {
    case "":
      return undefined;
    case "virtual":
      return { env: virtualEnv(), tools: CodingTools };
    case "sandbox":
      return {
        env: sandboxEnv({
          vcpus: 1,
          // A warm VM for a quick follow-up, not for an idle session.
          idleMs: 60_000,
          budget: { vmSeconds: Number(env.SANDBOX_VM_SECONDS ?? 900) || 900 },
          network: {
            allow: env.SANDBOX_ALLOW
              ? env.SANDBOX_ALLOW.split(",").map((host) => host.trim())
              : SANDBOX_ALLOW,
          },
        }),
        tools: CodingTools,
      };
    default:
      throw new Error(
        `WORKSPACE must be "virtual" or "sandbox", not "${env.WORKSPACE}"`,
      );
  }
}
