---
name: documents
description: How to read Word, PDF, HTML, Excel and PowerPoint files, check an HTML page's charts, convert a PDF to Word, mark up Word files and edit cells and slide text with the documents tool. Load it before opening, editing, commenting on or responding to any document.
---

# Documents

The `documents` tool does every change to a document. It finds the text, keeps the
formatting, signs every change with `author`, and never touches the original.

## Choose the command

Always `read` first, every part: pass `offset` from the previous part until it ends. Then:

| You want to | Use |
| --- | --- |
| Change a few words: a figure, a term, a short phrase | `propose_edits`: `{op: "replace", quote, new, rationale}`; `delete`; or `insert_after` with `new` |
| Rewrite most of a paragraph, or make several changes in one | `revise`: `{paragraph: "p-012", text: <its full new text>, rationale}` |
| Remove a whole numbered section and keep the numbering | `remove_section`: `{from, through, keep, rationale}` |
| Comment without changing text, or reply on a thread | `comment`: `{quote, text}`, or `{thread, text}` |
| Answer markup already there | `respond`: accept or reject by change number, reply on a thread, or counter with your own change |
| See a PDF page as an image (a scan, a signature, a chart) | `render`, then open the image it returns |
| Check that each chart on an HTML page makes sense | `render` the page, then open each chart image it returns; `pages: "2"` renders chart 2 alone |
| Mark up a PDF, which can't hold tracked changes | `convert` it to Word: `{path: "msa.pdf", output: "outputs/msa.docx"}`, then `read` the `.docx` and change it with the commands above |
| See what a workbook holds | `read` with no range: the sheet index, then the first rows. Then `read` one sheet (`pages: "2"`) or block (`range: "Sales!A1:F50"`) |
| See a workbook's formulas | `read` with `formulas: true` and a `range`: each formula beside its cached value |
| Change a cell | `propose_edits`: `{op: "replace", paragraph: "Sales!B3", quote: <its value from read>, new, rationale}` |
| Change words on a slide, in a table cell or in speaker notes | `propose_edits`: `{op: "replace", paragraph: "s2.3", quote, new, rationale}`; `s2.notes` for the notes |

Every change carries its `rationale`. In Word it becomes a margin comment; workbooks and decks
hold no tracked changes or comments here, so their edits are direct: give the rationales in your reply.

## Paths

The first change takes `path` (the file you were given) and `output` (a new file under
`outputs/`). Every later change takes `path` set to that output and no `output`. Never
rebuild a file from scratch.

After `convert`, the converted `.docx` is the file you change: pass it as `path` with no
`output`.

## Quoting

Copy quotes from the text after the paragraph id in `read`, within one paragraph, and
pass that `paragraph` id. Quote only enough to find the place once; `near` or
`occurrence` picks one match when it repeats. Spacing, curly quotes, dashes,
capitalization, soft hyphens and a leading list number are forgiven; words are not. With `revise` there is nothing to quote:
copy the paragraph's current text and change only what must change.

## PDFs you are asked to mark up

`convert` rebuilds the PDF as Word headings, paragraphs and tables, set in the PDF's
fonts, spacing and indents, with its running header and footer. Images and page breaks
don't come over exactly. `read` the converted file before changing it, and check that clause
numbers and tables came over as the PDF shows them. In your reply, say that the redline is
on a Word copy converted from the PDF.

If `convert` reports pages with no text layer, it wrote nothing. `render` those pages to
see them, and tell the person the PDF needs OCR before it can be redlined. Don't retype
a scanned page into the document.

## Workbooks

Never print a workbook from Python or the shell to look at it: a whole sheet dumped through
openpyxl or pandas fills the context and stays there for every later turn. `read` it instead:

1. `read` with no range gives the sheet index (each sheet's used range, rows, columns, formulas
   and notes) and the first rows. Stop there if that answers the question.
2. `read` the sheet you need with `pages: "2"`, or only the block you need with `range`:
   `Sales!A1:F50`, whole columns `Sales!B:D`, or rows `Sales!100:150`. Quote a sheet name with
   spaces: `'Q1 data'!A1:C9`.
3. A long sheet comes in parts: the last line says which rows are left and gives the `offset`
   for the next part. Ask only for the rows you need rather than paging through everything.

Cells show cached values: what Excel last calculated. A formula with no cached value shows
its formula. Pass `formulas: true` to see each formula beside its value, on a small `range`.
A cell cut short says which `range` reads it whole.

To change a cell, give it as `paragraph` (`Sales!B3`) and quote its current value from `read`
(`(empty)` for an empty cell). `new` is stored as a number when it is a plain number, as a
formula when it starts with `=`, and as text otherwise. Quote part of a text cell to change only
those words. An edit can't add or remove rows, columns or sheets, or change formatting; say so
in your reply rather than working around it. Formulas that depend on a changed cell lose their
cached value until Excel or LibreOffice recalculates the file; the result says which.

## Decks

`read` gives each slide's text blocks with ids: `[s2.3]` is slide 2's third block, a table's
cells are numbered row by row from the id before its rows, and `[s2.notes]` is the slide's
speaker notes. Pass `pages: "4-6"` for some slides; a long deck comes in parts by `offset`.
Charts and pictures are named, not read.

To change words, quote them within one block and pass its id as `paragraph`. An edit replaces
text in place and keeps its formatting. It can't add or remove slides, shapes or table rows, or
change a chart; say so in your reply.

## When something fails

Each item reports `applied` or `FAILED` with a reason; a failed item changed nothing and
the rest still went in. Resubmit only the failed ones, with `path` set to the saved file:

- `not_found`: use the `closest` text it lists, or `read` again; your earlier changes may
  have moved the text. If the paragraph changed a lot, `revise` it by id.
- `ambiguous`: add `paragraph`, `near` or `occurrence`. For a workbook or deck it lists the
  cells or blocks that match; pick one by its id.
- `paragraph_not_found`: take the paragraph id, cell or block id from a fresh `read`.
- `occurrence_out_of_range`: the quote appears fewer times than `occurrence` says;
  count again in a fresh `read`.
- `empty_quote`: pass the text to change.
- `crosses_marker` or `unaddressable`: the change crosses something Word keeps (a tab, a
  field, a content control). Change the words on each side separately, or `revise` the
  paragraph with its full new text.
- `change_not_found` or `invalid_changes`: take change numbers from a fresh `read`;
  resolving changes renumbers the rest.

Never resubmit an applied item: it would apply twice.

## Don't drop to a script

Don't write Python or shell to read or change a document, and don't edit its XML: the tool covers
the changes above, keeps the file valid and records who changed what. If it truly can't do
something, say so in your reply rather than working around it. Read the result back with
`read` before you finish.

A profile may add hints for one kind of work, as a skill beside this one; follow both.
