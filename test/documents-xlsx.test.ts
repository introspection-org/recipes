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
  XLSX_DOCUMENT_CAPABILITIES,
  XlsxDocumentAdapter,
} from "../packages/documents/xlsx/src/index.js";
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
let python = "";
let tool: Tool;

function environment(): string {
  const path = join(tmpdir(), "recipe-documents-env-xlsx-tests");
  execFileSync("uv", ["sync", "--frozen", "--quiet", "--project", project], {
    env: { ...process.env, UV_PROJECT_ENVIRONMENT: path },
    stdio: "inherit",
  });
  return join(path, "bin", "python");
}

function documents(): Tool {
  const pi = createMockExtensionAPI();
  registerDocumentTools(
    pi,
    [
      new XlsxDocumentAdapter({
        runHelper: runDocumentHelper,
        env: { ...process.env, RECIPE_DOCUMENTS_PYTHON: python },
      }),
    ],
    { cwd },
  );
  return pi.tools.get("documents") as unknown as Tool;
}

/** What an agent got by dumping the workbook through openpyxl in bash: every row of every sheet. */
function fullDump(path: string): string {
  return execFileSync(
    python,
    [
      "-c",
      "import sys\nfrom openpyxl import load_workbook\nwb = load_workbook(sys.argv[1], data_only=True)\n" +
        "for ws in wb:\n    print(ws.title)\n    for row in ws.iter_rows(values_only=True):\n        print(row)",
      path,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
}

beforeAll(() => {
  python = environment();
  cwd = mkdtempSync(join(tmpdir(), "documents-xlsx-"));
  execFileSync(python, [join(fixtures, "make_workbook.py"), cwd]);
  tool = documents();
}, 300_000);

const text = (result: { content: Array<{ text?: string }> }) =>
  result.content.at(-1)?.text ?? "";

// Each test starts Python; CI runners take several seconds per call.
describe("xlsx adapter", { timeout: 30_000 }, () => {
  it("registers read and propose_edits, and nothing it can't do", () => {
    expect(documentCommandsFor(XLSX_DOCUMENT_CAPABILITIES)).toEqual([
      "read",
      "propose_edits",
    ]);
  });

  it("reads a large workbook as its sheet index and each sheet's first rows", async () => {
    const result = await tool.execute("1", {
      command: "read",
      path: "orders.xlsx",
    });
    const body = text(result);
    expect(body).toContain("| 1 | Orders | A1:G2001 | 2001 | 7 | 2000 | 0 |");
    expect(body).toContain(
      "| 5 | ORD-10004 |",
    );
    expect(body).not.toContain("| 6 | ORD-10005 |");
    expect(body).toContain('[... 1,996 more row(s) from row 6: range "Orders!A6:G205"]');
    expect(body).toContain("## Summary (A1:B5)");
    expect(body.length).toBeLessThan(3_000);
    expect(result.details.next_offset).toBeNull();
    expect(result.details.preview).toBe(true);
  });

  it("reads sheets named by pages as a bounded page that names the next offset", async () => {
    const result = await tool.execute("1", {
      command: "read",
      path: "orders.xlsx",
      pages: "1-4",
    });
    const body = text(result);
    const lines = body.split("\n");
    expect(lines[0]).toBe(
      "Workbook: 4 sheet(s). Cells show cached values; pass formulas: true to see formulas.",
    );
    expect(body).toContain("| 1 | Orders | A1:G2001 | 2001 | 7 | 2000 | 0 |");
    expect(body).toContain("| 2 | Summary | A1:B5 | 5 | 2 | 4 | 1 |");
    expect(body).toContain("| 4 | Lookup (hidden) | A1:B1 | 1 | 2 | 0 | 0 |");
    expect(body).toContain(
      "## Orders (A1:G2001)\n| | A | B | C | D | E | F | G |\n|---|---|---|---|---|---|---|---|\n" +
        "| 1 | Order ID | Date | Region | Product | Units | Unit price | Total |\n" +
        "| 2 | ORD-10001 | 2026-01-02 | South | Gadget | 2 | 2.37 | 4.74 |",
    );
    expect(body).not.toContain("=E2*F2");
    expect(body.length).toBeLessThanOrEqual(20_000);
    const next = result.details.next_offset as number;
    expect(next).toBeGreaterThan(100);
    expect(lines.at(-1)).toBe(
      `[... more: ${(2001 - next).toLocaleString("en-US")} row(s) of Orders from row ${next + 1}, then Summary, Notes, Lookup. ` +
        `Pass offset ${next} to continue, or range "Orders!A${next + 1}:G${next + 200}" for a block.]`,
    );
    const dump = fullDump(join(cwd, "orders.xlsx"));
    expect(dump.length).toBeGreaterThan(5 * body.length);
  });

  it("pages through every row exactly once by offset", async () => {
    const seen: string[] = [];
    let offset: number | null = 0;
    let calls = 0;
    while (offset !== null) {
      const result = await tool.execute("2", {
        command: "read",
        path: "orders.xlsx",
        offset,
        pages: "1-4",
        budget: 80_000,
      });
      const body = text(result);
      if (offset > 0) {
        expect(body).not.toContain("Workbook:");
        expect(body).toMatch(
          /## Orders \(A1:G2001\), from row \d+\n\| \| A \| B/,
        );
      }
      seen.push(...(body.match(/ORD-\d+/g) ?? []));
      offset = result.details.next_offset;
      calls += 1;
    }
    expect(calls).toBeGreaterThan(1);
    expect(seen).toHaveLength(2000);
    expect(new Set(seen).size).toBe(2000);
  });

  it("reads one sheet or block by range, with formulas and notes on request", async () => {
    const summary = text(
      await tool.execute("3", {
        command: "read",
        path: "orders.xlsx",
        range: "summary",
        formulas: true,
      }),
    );
    expect(summary).toBe(
      [
        "## Summary (A1:B5)",
        "| | A | B |",
        "|---|---|---|",
        "| 1 | Region | Total units |",
        "| 2 | North | =SUMIF(Orders!C:C,A2,Orders!E:E) → 12500 |",
        "| 3 | South | =SUMIF(Orders!C:C,A3,Orders!E:E) → 13000 |",
        "| 4 | East | =SUMIF(Orders!C:C,A4,Orders!E:E) → 12500 |",
        "| 5 | West | =SUMIF(Orders!C:C,A5,Orders!E:E) → 13000 |",
        "Notes: B2 (Finance): Check against the ERP export",
      ].join("\n"),
    );
    const block = text(
      await tool.execute("4", {
        command: "read",
        path: "orders.xlsx",
        range: "Orders!$C$1:D3",
      }),
    );
    expect(block).toBe(
      "## Orders (C1:D3)\n| | C | D |\n|---|---|---|\n| 1 | Region | Product |\n| 2 | South | Gadget |\n| 3 | East | Sprocket |",
    );
    const third = text(
      await tool.execute("5", {
        command: "read",
        path: "orders.xlsx",
        pages: "3",
      }),
    );
    expect(third).toContain("## Notes (A1:A3)");
    expect(third).not.toContain("## Orders");
  });

  it("escapes pipes and line breaks, and says how to read a cut cell whole", async () => {
    const notes = text(
      await tool.execute("6", {
        command: "read",
        path: "orders.xlsx",
        range: "Notes",
      }),
    );
    expect(notes).toContain("| 1 | Prices exclude tax \\| duty |");
    expect(notes).toContain("| 2 | Source: ERP export<br>Refreshed monthly |");
    expect(notes).toContain("…[+300 chars: read range Notes!A3] |");
    const whole = text(
      await tool.execute("7", {
        command: "read",
        path: "orders.xlsx",
        range: "Notes!A3",
      }),
    );
    expect(whole).toContain("x".repeat(590) + " |");
  });

  it("shows a formula with no cached value, and says why", async () => {
    const body = text(
      await tool.execute("8", { command: "read", path: "model.xlsx" }),
    );
    expect(body).toContain("| 3 | Next year | =B2*(1+B1) |");
    expect(body).toContain(
      "1 formula cell(s) have no cached value (the file was never recalculated): their formulas are shown.",
    );
  });

  it("refuses an unknown sheet, naming the sheets, and a range with pages", async () => {
    await expect(
      tool.execute("9", {
        command: "read",
        path: "orders.xlsx",
        range: "Costs!A1",
      }),
    ).rejects.toThrow(
      "there is no sheet 'Costs': the sheets are Orders, Summary, Notes, Lookup",
    );
    await expect(
      tool.execute("10", {
        command: "read",
        path: "orders.xlsx",
        range: "Orders",
        pages: "1",
      }),
    ).rejects.toThrow("pass range or pages, not both");
  });

  it("edits cells into a copy under outputs/, and never the original", async () => {
    const original = readFileSync(join(cwd, "orders.xlsx"));
    const result = await tool.execute("11", {
      command: "propose_edits",
      path: "orders.xlsx",
      output: "outputs/orders.xlsx",
      author: "Ann Analyst",
      edits: [
        {
          op: "replace",
          paragraph: "Orders!E2",
          quote: "2",
          new: "30",
          rationale: "Recounted",
        },
        {
          op: "replace",
          quote: "Prices exclude tax | duty",
          new: "Prices include tax",
          rationale: "Policy changed",
        },
        {
          op: "replace",
          paragraph: "Notes!A6",
          quote: "(empty)",
          new: "=Summary!B2*2",
          rationale: "Doubled",
        },
        {
          op: "insert_after",
          paragraph: "Notes!A2",
          quote: "ERP",
          new: " (v2)",
          rationale: "New export",
        },
        { op: "replace", quote: "North", new: "N", rationale: "Shorter" },
        {
          op: "replace",
          paragraph: "Orders!E3",
          quote: "99",
          new: "1",
          rationale: "Wrong",
        },
        {
          op: "replace",
          paragraph: "Orders!ZZ",
          quote: "1",
          new: "1",
          rationale: "Bad cell",
        },
        {
          op: "replace",
          paragraph: "Summary!B2",
          quote: "12500",
          new: "12600",
          rationale: "Sheet with a note",
        },
      ],
    });
    const body = text(result);
    expect(body.split("\n")[0]).toBe("5 of 8 edit(s) applied; saved.");
    expect(body).toContain("edit 0: applied Orders!E2: '2' -> '30'");
    expect(body).toContain(
      "edit 1: applied Notes!A1: 'Prices exclude tax | duty' -> 'Prices include tax'",
    );
    expect(body).toContain(
      "edit 2: applied Notes!A6: '(empty)' -> '=Summary!B2*2'",
    );
    expect(body).toContain("edit 3: applied Notes!A2:");
    expect(body).toMatch(
      /edit 4: FAILED ambiguous: \d+ cells hold 'North': give the cell as paragraph\n {4}cells: Orders!C5,/,
    );
    expect(body).toContain(
      "edit 5: FAILED not_found: Orders!E3 holds '3', not '99'",
    );
    expect(body).toContain(
      "edit 6: FAILED paragraph_not_found: 'Orders!ZZ' is not one cell",
    );
    expect(body).toContain(
      "edit 7: applied Summary!B2: '=SUMIF(Orders!C:C,A2,Orders!E:E)' -> '12600'",
    );
    expect(body).toContain(
      "A workbook holds no tracked changes here: the edits are direct, so give their rationales in your reply.",
    );
    expect(body).toContain(
      "Resubmit only the failed edit(s), with path set to the saved file.",
    );
    expect(result.details.output).toBe(join("outputs", "orders.xlsx"));
    expect(readFileSync(join(cwd, "orders.xlsx")).equals(original)).toBe(true);

    const notes = text(
      await tool.execute("12", {
        command: "read",
        path: "outputs/orders.xlsx",
        range: "Notes!A1:A6",
      }),
    );
    expect(notes).toContain("| 1 | Prices include tax |");
    expect(notes).toContain(
      "| 2 | Source: ERP (v2) export<br>Refreshed monthly |",
    );
    expect(notes).toContain("| 6 | =Summary!B2*2 |");
    expect(notes).not.toContain("Notes:");
    const units = text(
      await tool.execute("13", {
        command: "read",
        path: "outputs/orders.xlsx",
        range: "Orders!E2",
      }),
    );
    expect(units).toContain("| 2 | 30 |");
    const summary = text(
      await tool.execute("13b", {
        command: "read",
        path: "outputs/orders.xlsx",
        range: "Summary!A2:B2",
      }),
    );
    expect(summary).toContain("| 2 | North | 12600 |");
    expect(summary).toContain(
      "Notes: B2 (Finance): Check against the ERP export",
    );
  });

  it("keeps editing its own output in place, and never the original", async () => {
    await tool.execute("14", {
      command: "propose_edits",
      path: "model.xlsx",
      output: "outputs/model.xlsx",
      author: "Ann",
      edits: [
        {
          op: "replace",
          paragraph: "B1",
          quote: "0.05",
          new: "0.07",
          rationale: "New forecast",
        },
      ],
    });
    const again = text(
      await tool.execute("15", {
        command: "propose_edits",
        path: "outputs/model.xlsx",
        author: "Ann",
        edits: [
          {
            op: "replace",
            paragraph: "Model!B2",
            quote: "1000",
            new: "1200",
            rationale: "Restated",
          },
        ],
      }),
    );
    expect(again.split("\n")[0]).toBe("1 of 1 edit(s) applied; saved.");
    await expect(
      tool.execute("16", {
        command: "propose_edits",
        path: "model.xlsx",
        author: "Ann",
        edits: [
          {
            op: "replace",
            paragraph: "B2",
            quote: "1000",
            new: "1",
            rationale: "x",
          },
        ],
      }),
    ).rejects.toThrow("Pass output: a new file under outputs/");
    const model = text(
      await tool.execute("17", { command: "read", path: "outputs/model.xlsx" }),
    );
    expect(model).toContain("| 1 | Growth | 0.07 |");
    expect(model).toContain("| 2 | Revenue | 1200 |");
  });
});
