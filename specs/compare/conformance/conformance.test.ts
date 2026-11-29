// Replays one exported trace per checker against inbox.ts: the `fixed` witness that reads
// every message must replay, and the `today` counterexample must not. The workflow puts the
// traces in SPEC_TRACES; without it this skips.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { State } from "./inbox.ts";
import { replay } from "./replay.ts";
import { fromItf, fromP, fromTlc } from "./traces.ts";

const dir = process.env.SPEC_TRACES ?? "";
const path = (f: string) => join(dir, f);
const has = (f: string) => dir !== "" && existsSync(path(f));

const tools: [string, string, (file: string) => State[]][] = [
  ["Quint ITF", "quint", (f) => fromItf(JSON.parse(readFileSync(f, "utf8")))],
  ["TLC text trace", "tlc", (f) => fromTlc(readFileSync(f, "utf8"))],
  ["P JSON trace", "p", (f) => fromP(JSON.parse(readFileSync(f, "utf8")))],
];
const ext: Record<string, string> = {
  quint: "itf.json",
  tlc: "txt",
  p: "trace.json",
};

describe.skipIf(dir === "")(
  "conformance: checker traces against inbox.ts",
  () => {
    for (const [name, tool, load] of tools) {
      const witness = `${tool}-witness.${ext[tool]}`;
      const today = `${tool}-today.${ext[tool]}`;

      it.skipIf(!has(witness))(`${name}: the fixed witness replays`, () => {
        const states = load(path(witness));
        expect(replay(states, 3).length).toBeGreaterThan(0);
        expect(states.at(-1)?.seen).toEqual([0, 1, 2]);
      });

      it.skipIf(!has(today))(
        `${name}: the today counterexample does not`,
        () => {
          expect(() => replay(load(path(today)), 3)).toThrow(
            /no action reaches/,
          );
        },
      );
    }

    it.skipIf(!has("quint-sampled"))(
      "Quint: sampled fixed traces replay",
      () => {
        const files = readdirSync(path("quint-sampled"));
        for (const f of files)
          replay(
            fromItf(
              JSON.parse(readFileSync(join(path("quint-sampled"), f), "utf8")),
            ),
            3,
          );
        expect(files.length).toBeGreaterThan(0);
      },
    );
  },
);
