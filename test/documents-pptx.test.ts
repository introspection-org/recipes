import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import {
  documentCommandsFor,
  registerDocumentTools,
  runDocumentHelper,
} from "../src/documents/index.js";
import {
  PPTX_DOCUMENT_CAPABILITIES,
  PptxDocumentAdapter,
} from "../packages/documents/pptx/src/index.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

type Tool = {
  execute(
    id: string,
    params: Record<string, unknown>,
  ): Promise<{ content: Array<{ text?: string }>; details: any }>;
};

const project = resolve("python/shared");
const fixtures = resolve("test/fixtures/documents");
let cwd = "";
let tool: Tool;

beforeAll(() => {
  const environment = join(tmpdir(), "recipe-documents-env-pptx-tests");
  execFileSync("uv", ["sync", "--frozen", "--quiet", "--project", project], {
    env: { ...process.env, UV_PROJECT_ENVIRONMENT: environment },
    stdio: "inherit",
  });
  const python = join(environment, "bin", "python");
  cwd = mkdtempSync(join(tmpdir(), "documents-pptx-"));
  execFileSync(python, [
    join(fixtures, "make_deck.py"),
    join(cwd, "deck.pptx"),
  ]);
  const pi = createMockExtensionAPI();
  registerDocumentTools(
    pi,
    [
      new PptxDocumentAdapter({
        runHelper: runDocumentHelper,
        env: { ...process.env, RECIPE_DOCUMENTS_PYTHON: python },
      }),
    ],
    { cwd },
  );
  tool = pi.tools.get("documents") as unknown as Tool;
}, 300_000);

const text = (result: { content: Array<{ text?: string }> }) =>
  result.content.at(-1)?.text ?? "";

// Each test starts Python; CI runners take several seconds per call.
describe("pptx adapter", { timeout: 30_000 }, () => {
  it("registers read and propose_edits, and nothing it can't do", () => {
    expect(documentCommandsFor(PPTX_DOCUMENT_CAPABILITIES)).toEqual([
      "read",
      "propose_edits",
    ]);
  });

  it("reads slides as text blocks with ids, tables and speaker notes", async () => {
    const body = text(
      await tool.execute("1", {
        command: "read",
        path: "deck.pptx",
        pages: "1-3",
      }),
    );
    expect(body).toBe(
      [
        "Deck: 28 slide(s). [s2.3] is slide 2's third text block and [s2.notes] its speaker notes: pass the id as paragraph, and quote from the text after it.",
        "## Slide 1: Quarterly review (layout: Title Slide)",
        "[s1.1] (title) Quarterly review",
        "[s1.2] (subtitle) Prepared for the board",
        "## Slide 2: Highlights (layout: Title and Content)",
        "[s2.1] (title) Highlights",
        "[s2.2] Revenue grew 12% to $4.2M",
        "[s2.3]   Churn fell to 3%",
        "[s2.notes] speaker notes: Pause after the revenue figure.",
        "## Slide 3: By region (layout: Title Only)",
        "[s3.1] (title) By region",
        "[s3.2..s3.7] table 'Table 2', 3x2, ids row by row:",
        "| Region | Revenue |",
        "|---|---|",
        "| North | $1.2M |",
        "| South | $3.0M |",
        "[s3.8] (chart 'Chart 3': its text is not read)",
      ].join("\n"),
    );
  });

  it("pages by slide and names the next offset", async () => {
    const first = await tool.execute("2", {
      command: "read",
      path: "deck.pptx",
      budget: 2000,
    });
    const body = text(first);
    expect(body.length).toBeLessThanOrEqual(2200);
    const next = first.details.next_offset as number;
    expect(next).toBeGreaterThan(3);
    expect(body.split("\n").at(-1)).toBe(
      `[... more: slides ${next + 1}-28 not shown. Pass offset ${next} to continue, or pages to pick slides.]`,
    );
    const second = text(
      await tool.execute("3", {
        command: "read",
        path: "deck.pptx",
        budget: 2000,
        offset: next,
      }),
    );
    expect(second).not.toContain("Deck:");
    expect(second.split("\n")[0]).toBe(
      `## Slide ${next + 1}: Appendix ${next - 2} (layout: Title and Content)`,
    );
  });

  it("replaces text in blocks, table cells and notes, into a copy under outputs/", async () => {
    const original = readFileSync(join(cwd, "deck.pptx"));
    const result = await tool.execute("4", {
      command: "propose_edits",
      path: "deck.pptx",
      output: "outputs/deck.pptx",
      author: "Ann",
      edits: [
        { op: "replace", quote: "12%", new: "14%", rationale: "Restated" },
        {
          op: "replace",
          paragraph: "s3.7",
          quote: "$3.0M",
          new: "$3.1M",
          rationale: "Late order",
        },
        {
          op: "insert_after",
          paragraph: "s2.notes",
          quote: "figure.",
          new: " Then the churn.",
          rationale: "Flow",
        },
        {
          op: "replace",
          quote: "Revenue",
          new: "Sales",
          rationale: "House term",
        },
        {
          op: "delete",
          paragraph: "s1.2",
          quote: "the shareholders",
          rationale: "Wrong",
        },
        {
          op: "replace",
          paragraph: "s99.1",
          quote: "x",
          new: "y",
          rationale: "Bad id",
        },
      ],
    });
    const body = text(result);
    expect(body.split("\n")[0]).toBe("3 of 6 edit(s) applied; saved.");
    expect(body).toContain("edit 0: applied s2.2: '12%' -> '14%'");
    expect(body).toContain("edit 1: applied s3.7: '$3.0M' -> '$3.1M'");
    expect(body).toContain(
      "edit 2: applied s2.notes: 'figure.' -> 'figure. Then the churn.'",
    );
    expect(body).toContain(
      "edit 3: FAILED ambiguous: 2 blocks hold the quote: pass paragraph\n    blocks: s2.2, s3.3",
    );
    expect(body).toContain(
      "edit 4: FAILED not_found: s1.2 reads 'Prepared for the board'",
    );
    expect(body).toContain(
      "edit 5: FAILED paragraph_not_found: there is no block s99.1",
    );
    expect(readFileSync(join(cwd, "deck.pptx")).equals(original)).toBe(true);

    const after = text(
      await tool.execute("5", {
        command: "read",
        path: "outputs/deck.pptx",
        pages: "2-3",
      }),
    );
    expect(after).toContain("[s2.2] Revenue grew 14% to $4.2M");
    expect(after).toContain(
      "[s2.notes] speaker notes: Pause after the revenue figure. Then the churn.",
    );
    expect(after).toContain("| South | $3.1M |");

    const again = text(
      await tool.execute("6", {
        command: "propose_edits",
        path: "outputs/deck.pptx",
        author: "Ann",
        edits: [
          {
            op: "replace",
            paragraph: "s3.3",
            quote: "Revenue",
            new: "Sales",
            rationale: "House term",
          },
        ],
      }),
    );
    expect(again.split("\n")[0]).toBe("1 of 1 edit(s) applied; saved.");
  });

  it("is not a command it doesn't support", async () => {
    await expect(
      tool.execute("7", {
        command: "comment",
        path: "deck.pptx",
        output: "outputs/c.pptx",
        author: "Ann",
        quote: "Highlights",
        text: "x",
      }),
    ).rejects.toThrow("Invalid documents command or arguments");
  });
});
