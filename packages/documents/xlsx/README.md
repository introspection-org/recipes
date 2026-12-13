# @introspection-ai/recipe-documents-xlsx

The Excel format for the Recipes [`documents` tool](../../../docs/documents/README.md):
`read` and `propose_edits` for `.xlsx` files, on
[paper-xlsx](https://github.com/paper-instruments/paper-xlsx), an import-compatible fork of
openpyxl that saves edits without dropping what it does not model.

```json
{ "pi": { "documents": [{ "format": "xlsx" }] } }
```

Recipes installs this package alongside itself (an `optionalDependencies` entry), so a
Recipe that declares the format without listing the package uses that copy, with its Python
environment. Declare it in `peerDependencies` (`"@introspection-ai/recipe-documents-xlsx": ">=X.Y.Z"`), which says the
platform provides it. To pin an exact version, list `"@introspection-ai/recipe-documents-xlsx": "X.Y.Z"` in
`dependencies` instead, and the Recipe's copy wins. `X.Y.Z` stands for a released version (`npm view @introspection-ai/recipe-documents-xlsx version`): a peer takes an open floor, `>=X.Y.Z`, and a pin an exact version.

## read

Built so an agent never needs to dump a workbook into its context:

```text
documents read  { path: "orders.xlsx" }                                  the sheet index, then the rows that fit
documents read  { path: "orders.xlsx", pages: "2" }                      one sheet
documents read  { path: "orders.xlsx", range: "Orders!A1:G50" }          a block of cells
documents read  { path: "orders.xlsx", range: "Summary", formulas: true } formulas beside cached values
documents read  { path: "orders.xlsx", offset: 268 }                     the next part
```

The index lists each sheet's used range, row and column counts, formulas and notes. Each
sheet is a GFM table headed by column letters with the row number first, so every value
carries its address. Parts hold about 20,000 characters, end on a whole row, and say which
rows are left and the `offset` or `range` that continues. A workbook too large for one part
reads, with no `pages` or `range`, as the index and each sheet's first five rows, so one large
data sheet does not crowd out the rest; name a sheet or block to read its data.

## propose_edits

Each edit sets one cell: `paragraph` is the cell (`Sales!B3`), `quote` its current value as
`read` shows it (`(empty)` for an empty cell), and `new` the value: a plain number is stored
as a number, `=...` as a formula, anything else as text. Quoting part of a text cell changes
only those words. The workbook loads in paper-xlsx's preserve mode, so untouched parts stay
as they were and an edit it can't save safely is refused. The result names formulas whose
cached value the save cleared; Excel or LibreOffice recalculates them on open.

Excel holds no tracked changes as Word does, so the edits are direct and each rationale is
reported, not saved. `comment` is not registered: paper-xlsx refuses to change the notes of a
sheet that already has some. Neither are structural edits, formatting or `render`.

## Python

`python/xlsx.py` runs in the shared environment every Python format shares: Recipes' own
`python/shared` project, with paper-xlsx. paper-xlsx keeps the `openpyxl` import name, so
openpyxl itself must never be installed beside it; the project constrains it out. The host
prepares the environment with uv and passes its interpreter to the adapter; the interpreter
order is the same as the PDF format's (`RECIPE_DOCUMENTS_PYTHON` first).
