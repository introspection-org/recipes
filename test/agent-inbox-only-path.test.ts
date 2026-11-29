/**
 * A message reaches an agent's session only through its inbox: nothing else
 * calls a session's or runner's `steer`/`followUp`, or sends root an agent message.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

function lines(pattern: RegExp): string[] {
  return files(SRC).flatMap((path) =>
    readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, index) =>
        pattern.test(line) && !line.trim().startsWith("//")
          ? [`${relative(SRC, path)}:${index + 1}`]
          : [],
      ),
  );
}

// The runner wraps its session; each inbox's `send` is the one caller.
const ALLOWED_SESSION_CALLS = {
  "child/agent.ts": 2,
  "child/inboxes.ts": 2,
  "run-controller.ts": 2,
};

describe("the inbox as the only path to a session", () => {
  it("is the only caller of a session's steer and followUp", () => {
    const counts: Record<string, number> = {};
    for (const site of lines(/\.(steer|followUp)\(/)) {
      const file = site.slice(0, site.lastIndexOf(":"));
      counts[file] = (counts[file] ?? 0) + 1;
    }
    expect(counts).toEqual(ALLOWED_SESSION_CALLS);
  });

  it("is the only sender of an agent message to root, with its wake", () => {
    expect(lines(/customType: AGENT_RUN_MESSAGE_TYPE/)).toHaveLength(2);
    expect(
      lines(/customType: AGENT_RUN_MESSAGE_TYPE/).every((site) =>
        site.startsWith("child/inboxes.ts:"),
      ),
    ).toBe(true);
  });
});
