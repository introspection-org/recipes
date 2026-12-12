/**
 * hideServersBehindTools over generated `codemode` sections: whatever the
 * servers, the forms Pi writes their namespace lines in, and what surrounds
 * them, no server behind a tool is named, nothing else is lost or reordered,
 * and filtering again changes nothing.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { hideServersBehindTools } from "../src/mcp/pi-client.js";
import { assertProperty, PROPERTY_TIMEOUT } from "./helpers/properties.js";

const INTRO =
  'Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:';
// Prefixes of one another and dashes Pi writes as underscores, so a filter
// matching by prefix or by raw id would show.
const IDS = ["crm", "crmx", "crm-ops", "docs", "docs-v2", "mail"];
const namespace = (id: string) => `mcp__${id.replace(/-/g, "_")}`;

const headLine = (id: string) =>
  fc
    .constantFrom(
      "",
      " (connecting: its tools are not listed yet; a call to one by name waits for it)",
      ": A server: with a colon, and (parentheses)",
    )
    .map((suffix) => `- ${namespace(id)}${suffix}`);

const docLines = fc.constantFrom(
  [],
  ["", "### `read`", "Read a file.", ""],
  ["Tools scripts can call: read, bash"],
);

const scenario = fc
  .uniqueArray(fc.constantFrom(...IDS), { minLength: 0, maxLength: IDS.length })
  .chain((listed) =>
    fc.record({
      listed: fc.constant(listed),
      heads: fc.tuple(...listed.map(headLine)),
      behind: fc.subarray(IDS),
      before: docLines,
      after: docLines,
    }),
  );

function isHead(line: string, ids: readonly string[]): boolean {
  return ids.some((id) => {
    const head = `- ${namespace(id)}`;
    return (
      line === head ||
      line.startsWith(`${head} (`) ||
      line.startsWith(`${head}: `)
    );
  });
}

describe("hideServersBehindTools, generated codemode sections", () => {
  it(
    "names no server behind a tool and keeps everything else in order",
    async () => {
      await assertProperty(
        "mcp-behind-prompt-codemode",
        fc.asyncProperty(
          scenario,
          async ({ listed, heads, behind, before, after }) => {
            const lines = [
              "<codemode>",
              ...before,
              ...(listed.length > 0 ? [INTRO, ...heads] : []),
              ...after,
              "</codemode>",
            ];
            const servers = behind.map((id) => ({ id, behind: ["mail"] }));
            const sections = { codemode: lines.join("\n") };

            hideServersBehindTools(sections, servers);
            const out = sections.codemode.split("\n");

            const kept = lines.filter((line) => !isHead(line, behind));
            const anyNamespace = kept.some((line) => line.startsWith("- "));
            const expected =
              behind.length === 0
                ? lines
                : kept.filter((line) => anyNamespace || line !== INTRO);
            expect(out).toEqual(expected);
            expect(out.some((line) => isHead(line, behind))).toBe(false);

            const again = { codemode: sections.codemode };
            hideServersBehindTools(again, servers);
            expect(again.codemode).toBe(sections.codemode);
          },
        ),
      );
    },
    PROPERTY_TIMEOUT,
  );
});
