"""Excel helper for the Recipes `documents` tool, on paper-xlsx (which imports as openpyxl).

python -I xlsx.py < request.json   ->   {"text": ..., "details": ...} or {"error": ...}

read: a sheet index, then each sheet as a GFM table whose header row is the column letters and
whose first column is the row number, so every cell is addressable as Sheet!B3. Cells show cached
values; `formulas` adds the formula. Paged by row: `offset` counts rows across the sheets read. A
whole-workbook read too large for the budget shows each sheet's first rows instead.
propose_edits: cell edits, saved in paper-xlsx's preserve mode, which keeps every part it does not
model and refuses an edit it can't save safely. Rationales are reported, not saved as notes: paper-xlsx
refuses to change the notes of a sheet that already has some, so a second edit would fail.
"""

import json
import math
import re
import shutil
import sys
import time
import zipfile
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from datetime import time as clock
from posixpath import dirname, join, normpath

STARTED = time.perf_counter()

TEXT_BUDGET = 20_000
# Rows of each sheet a whole-workbook read shows when the whole workbook does not fit in the budget.
PREVIEW_ROWS = 5
# Kept back from the budget for the lines after the last row: the uncached-formula note and the pointer onward.
TAIL = 400
# A cell longer than this is cut in a multi-cell read; a range of one cell shows it whole.
CELL_LIMIT = 300
EMPTY = "(empty)"
NUMBER = re.compile(r"^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?$")
FORMULA_ELEMENT = re.compile(rb"<(?:\w+:)?f[\s>/]")
COMMENTS_TYPE = "/comments"


class EditFailure(Exception):
    def __init__(self, reason: str, message: str, candidates: list[str] | None = None):
        super().__init__(message)
        self.reason = reason
        self.message = message
        self.candidates = candidates or []


# --- values -----------------------------------------------------------------------------------


def shown(value) -> str:
    """A cell value as read shows it (and as a quote must give it)."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float):
        if math.isfinite(value) and value == int(value) and abs(value) < 1e15:
            return str(int(value))
        return "%.15g" % value
    if isinstance(value, datetime):
        return value.date().isoformat() if value.time() == clock(0) else value.isoformat(sep=" ")
    if isinstance(value, (date, clock)):
        return value.isoformat()
    if isinstance(value, timedelta):
        return str(value)
    text = getattr(value, "text", None)  # ArrayFormula, DataTableFormula
    if isinstance(text, str):
        return text
    return str(value)


def formula_of(value) -> str | None:
    if isinstance(value, str) and value.startswith("="):
        return value
    text = getattr(value, "text", None)
    return text if isinstance(text, str) else None


def table_cell(text: str, limit: int | None, ref: str = "") -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if limit is not None and len(text) > limit:
        text = text[:limit] + f"…[+{len(text) - limit:,} chars: read range {ref}]"
    return text.replace("\\", "\\\\").replace("|", "\\|").replace("\n", "<br>")


def typed(new: str):
    """What `new` stores: = starts a formula, a plain number is a number, TRUE/FALSE a boolean, else text."""
    if new.startswith("="):
        return new
    if NUMBER.match(new):
        return float(new) if any(c in new for c in ".eE") else int(new)
    if new in ("TRUE", "FALSE"):
        return new == "TRUE"
    return new


# --- the workbook's parts ---------------------------------------------------------------------


def sheet_parts(path: str, worksheets) -> dict[str, dict]:
    """Per sheet title: its formula count and its notes, read from the package without loading cells."""
    from openpyxl.comments.comment_sheet import CommentSheet
    from openpyxl.xml.functions import fromstring

    out: dict[str, dict] = {}
    with zipfile.ZipFile(path) as package:
        names = set(package.namelist())
        for ws in worksheets:
            part = getattr(ws, "_worksheet_path", None)
            info = {"formulas": 0, "notes": {}}
            out[ws.title] = info
            if not part or part not in names:
                continue
            info["formulas"] = len(FORMULA_ELEMENT.findall(package.read(part)))
            rels = join(dirname(part), "_rels", part.rsplit("/", 1)[-1] + ".rels")
            if rels not in names:
                continue
            for rel in fromstring(package.read(rels)):
                if not rel.get("Type", "").endswith(COMMENTS_TYPE):
                    continue
                target = rel.get("Target", "")
                target = normpath(target.lstrip("/") if target.startswith("/") else join(dirname(part), target))
                if target not in names:
                    continue
                sheet = CommentSheet.from_tree(fromstring(package.read(target)))
                authors = list(sheet.authors.author)
                for record in sheet.commentList:
                    author = authors[record.authorId] if record.authorId is not None and record.authorId < len(authors) else ""
                    body = record.text.content if record.text is not None else ""
                    info["notes"][record.ref] = (author, " ".join(body.split()))
    return out


def extent(ws) -> tuple[int, int, int, int] | None:
    """(min_row, min_col, max_row, max_col) of the used range, or None for an empty sheet."""
    from openpyxl.utils.cell import range_boundaries

    try:
        dimension = ws.calculate_dimension()
    except ValueError:  # no <dimension> element: find the extent by reading
        dimension = None
    if dimension is None or ws.max_row is None:
        ws.reset_dimensions()
        top = left = None
        bottom = right = 0
        for row in ws.iter_rows():
            for cell in row:
                if getattr(cell, "value", None) is not None:
                    top = cell.row if top is None else min(top, cell.row)
                    left = cell.column if left is None else min(left, cell.column)
                    bottom, right = max(bottom, cell.row), max(right, cell.column)
        return None if top is None else (top, left, bottom, right)
    left, top, right, bottom = range_boundaries(dimension)
    if (top, left, bottom, right) == (1, 1, 1, 1):
        first = next(ws.iter_rows(min_row=1, max_row=1, max_col=1, values_only=True), (None,))
        if first[0] is None:
            return None
    return top, left, bottom, right


def address(top: int, left: int, bottom: int, right: int) -> str:
    from openpyxl.utils.cell import get_column_letter

    return f"{get_column_letter(left)}{top}:{get_column_letter(right)}{bottom}"


def sheet_numbers(spec, total: int) -> list[int]:
    numbers: list[int] = []
    for part in str(spec).replace(" ", "").split(","):
        if not part:
            continue
        first, _, last = part.partition("-")
        if not first.isdigit() or (last and not last.isdigit()):
            raise ValueError(f"pages takes sheet numbers from the index, like 2 or 1-3, not {part!r}")
        for n in range(int(first), int(last or first) + 1):
            if not 1 <= n <= total:
                raise ValueError(f"there is no sheet {n}: the workbook has {total}")
            if n not in numbers:
                numbers.append(n)
    return numbers


def split_range(spec: str, titles: list[str]) -> tuple[str, str | None]:
    """'Sales', 'Sales!A1:F50', "'Q1 data'!B:B" or 'A1:C9' (one-sheet workbook) -> (sheet title, cells or None)."""
    spec = spec.strip()
    if "!" in spec:
        sheet, _, cells = spec.rpartition("!")
    elif spec.strip("'").replace("''", "'").lower() in (title.lower() for title in titles):
        sheet, cells = spec, None
    elif len(titles) == 1:
        sheet, cells = titles[0], spec
    else:
        raise ValueError(f"name the sheet in range, like {titles[0]}!{spec}: the sheets are {', '.join(titles)}")
    if sheet.startswith("'") and sheet.endswith("'") and len(sheet) > 1:
        sheet = sheet[1:-1].replace("''", "'")
    match = next((t for t in titles if t == sheet), None) or next((t for t in titles if t.lower() == sheet.lower()), None)
    if match is None:
        raise ValueError(f"there is no sheet {sheet!r}: the sheets are {', '.join(titles)}")
    return match, (cells.replace("$", "").upper() if cells else None)


# --- read -------------------------------------------------------------------------------------


@dataclass
class Segment:
    title: str
    top: int
    left: int
    bottom: int
    right: int

    @property
    def rows(self) -> int:
        return self.bottom - self.top + 1


def read(request: dict) -> dict:
    whole = read_rows(request)
    # A whole-workbook read that does not fit shows each sheet's first rows instead of filling the budget with the
    # first sheet: a large data sheet would otherwise crowd out the others, which the next read then has to name.
    overview = not request.get("range") and not request.get("pages") and not request.get("offset")
    if overview and whole["details"]["next_offset"] is not None:
        return read_rows(request, PREVIEW_ROWS)
    return whole


def read_rows(request: dict, preview_rows: int | None = None) -> dict:
    from openpyxl import load_workbook
    from openpyxl.utils.cell import get_column_letter, range_boundaries

    path = request["path"]
    show_formulas = bool(request.get("formulas"))
    offset = max(int(request.get("offset") or 0), 0)
    budget = int(request.get("budget") or TEXT_BUDGET)
    selection = request.get("range")
    if selection and request.get("pages"):
        raise ValueError("pass range or pages, not both")

    values = load_workbook(path, read_only=True, data_only=True)
    formulas_book = None
    try:
        sheets = list(values.worksheets)
        titles = [ws.title for ws in sheets]
        chart_sheets = [cs.title for cs in getattr(values, "chartsheets", [])]
        parts = sheet_parts(path, sheets)
        extents = {ws.title: extent(ws) for ws in sheets}

        segments: list[Segment] = []
        if selection:
            title, cells = split_range(selection, titles)
            used = extents[title]
            if cells is None:
                if used:
                    segments.append(Segment(title, *used))
            else:
                try:
                    left, top, right, bottom = range_boundaries(cells)
                except (ValueError, TypeError):
                    raise ValueError(f"range {selection!r} is not a cell range like Sales!A1:F50, Sales!B:D or Sales!5:9") from None
                top = top or (used[0] if used else 1)
                bottom = bottom or (used[2] if used else 1)
                left = left or (used[1] if used else 1)
                right = right or (used[3] if used else 1)
                segments.append(Segment(title, top, left, bottom, right))
        else:
            numbers = sheet_numbers(request["pages"], len(sheets)) if request.get("pages") else range(1, len(sheets) + 1)
            for number in numbers:
                used = extents[titles[number - 1]]
                if used:
                    segments.append(Segment(titles[number - 1], *used))
        total = sum(segment.rows for segment in segments)
        if offset and offset >= total:
            raise ValueError(f"offset {offset} is past the end: this read has {total} rows")
        single_cell = len(segments) == 1 and segments[0].rows == 1 and segments[0].left == segments[0].right
        limit = None if single_cell else CELL_LIMIT

        lines: list[str] = []
        if offset == 0 and not selection:
            lines.append(
                f"Workbook: {len(sheets)} sheet(s)" + (f", {len(chart_sheets)} chart sheet(s) ({', '.join(chart_sheets)})" if chart_sheets else "")
                + ". Cells show cached values" + ("" if show_formulas else "; pass formulas: true to see formulas") + "."
            )
            lines.append("| # | Sheet | Used range | Rows | Columns | Formulas | Notes |")
            lines.append("|---|---|---|---|---|---|---|")
            for number, ws in enumerate(sheets, 1):
                used = extents[ws.title]
                state = "" if ws.sheet_state == "visible" else f" ({ws.sheet_state})"
                lines.append(
                    f"| {number} | {table_cell(ws.title, None)}{state} | {address(*used) if used else 'empty'} | "
                    f"{used[2] - used[0] + 1 if used else 0} | {used[3] - used[1] + 1 if used else 0} | "
                    f"{parts[ws.title]['formulas']} | {len(parts[ws.title]['notes'])} |"
                )
            lines.append('Read one sheet with pages: "2", or a block of cells with range: "Sheet!A1:F50".')

        used_chars = sum(len(line) + 1 for line in lines)
        position = 0
        next_offset = None
        uncached = 0
        emitted = 0
        stopped_at: tuple[Segment, int] | None = None
        for segment in segments:
            if next_offset is not None:
                break
            if position + segment.rows <= offset:
                position += segment.rows
                continue
            start = segment.top + max(offset - position, 0)
            ws = values[segment.title]
            has_formulas = parts[segment.title]["formulas"] > 0
            formula_rows = None
            if has_formulas:
                formulas_book = formulas_book or load_workbook(path, read_only=True, data_only=False)
                formula_rows = formulas_book[segment.title].iter_rows(
                    min_row=start, max_row=segment.bottom, min_col=segment.left, max_col=segment.right, values_only=True)
            header = f"## {segment.title} ({address(segment.top, segment.left, segment.bottom, segment.right)})"
            if start > segment.top:
                header += f", from row {start}"
            pending: list[str] = []
            pending_chars = len(header) + 1
            width = 0
            notes_shown: list[str] = []
            notes = parts[segment.title]["notes"]
            row_number = start
            previewed = None
            for row in ws.iter_rows(min_row=start, max_row=segment.bottom, min_col=segment.left, max_col=segment.right, values_only=True):
                formula_row = next(formula_rows) if formula_rows is not None else None
                cells = []
                row_uncached = 0
                for index, value in enumerate(row):
                    formula = formula_of(formula_row[index]) if formula_row is not None and index < len(formula_row) else None
                    if formula and value is None:
                        row_uncached += 1
                        text = formula
                    elif formula and show_formulas:
                        text = f"{formula} → {shown(value)}"
                    else:
                        text = shown(value)
                    cells.append(table_cell(text, limit, f"{quoted(segment.title)}!{get_column_letter(segment.left + index)}{row_number}"))
                while cells and cells[-1] == "":
                    cells.pop()
                if cells and preview_rows is not None and len(pending) == preview_rows:
                    previewed = row_number
                    break
                if cells:
                    line = f"| {row_number} | " + " | ".join(cells) + " |"
                    if emitted and used_chars + pending_chars + len(line) + 1 > budget - TAIL:
                        next_offset = position + row_number - segment.top
                        stopped_at = (segment, row_number)
                        break
                    pending.append(line)
                    pending_chars += len(line) + 1
                    emitted += 1
                    uncached += row_uncached
                    width = max(width, len(cells))
                    for column in range(segment.left, segment.left + len(cells)):
                        ref = f"{get_column_letter(column)}{row_number}"
                        if ref in notes:
                            notes_shown.append(ref)
                row_number += 1
            lines.append(header)
            if pending:
                letters = [get_column_letter(c) for c in range(segment.left, segment.left + width)]
                lines.append("| | " + " | ".join(letters) + " |")
                lines.append("|---|" + "---|" * width)
                lines += pending
            elif next_offset is None:
                lines.append("(no values in this range)")
            if previewed is not None:
                lines.append(
                    f"[... {segment.bottom - previewed + 1:,} more row(s) from row {previewed}: range "
                    f"\"{quoted(segment.title)}!{address(previewed, segment.left, min(segment.bottom, previewed + 199), segment.right)}\"]"
                )
            if notes_shown:
                lines.append("Notes: " + "; ".join(f"{ref} ({notes[ref][0] or 'unknown'}): {notes[ref][1]}" for ref in notes_shown))
            used_chars = sum(len(line) + 1 for line in lines)
            position += segment.rows

        if uncached:
            lines.append(f"{uncached} formula cell(s) have no cached value (the file was never recalculated): their formulas are shown.")
        if next_offset is not None and stopped_at is not None:
            segment, row = stopped_at
            later = [s.title for s in segments[segments.index(segment) + 1:]]
            rest = f"{segment.bottom - row + 1:,} row(s) of {segment.title} from row {row}" + (f", then {', '.join(later)}" if later else "")
            lines.append(
                f"[... more: {rest}. Pass offset {next_offset} to continue, or range "
                f"\"{quoted(segment.title)}!{address(row, segment.left, min(segment.bottom, row + 199), segment.right)}\" for a block.]"
            )
        return {
            "text": "\n".join(lines),
            "details": {
                "sheets": [
                    {"name": ws.title, "range": address(*extents[ws.title]) if extents[ws.title] else None,
                     "formulas": parts[ws.title]["formulas"], "notes": len(parts[ws.title]["notes"])}
                    for ws in sheets
                ],
                "rows": total,
                "next_offset": next_offset,
                "preview": preview_rows is not None,
            },
        }
    finally:
        values.close()
        if formulas_book is not None:
            formulas_book.close()


def quoted(title: str) -> str:
    return title if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", title) else "'" + title.replace("'", "''") + "'"


# --- writes -----------------------------------------------------------------------------------


def target_cell(workbook, reference: str):
    """The cell `reference` names (Sales!B3, or B3 in a one-sheet workbook)."""
    from openpyxl.utils.cell import coordinate_from_string
    from openpyxl.utils.exceptions import CellCoordinatesException

    titles = workbook.sheetnames
    try:
        title, cells = split_range(reference, titles)
    except ValueError as error:
        raise EditFailure("paragraph_not_found", str(error)) from None
    try:
        coordinate_from_string(cells or "")
    except (CellCoordinatesException, ValueError, TypeError):
        raise EditFailure("paragraph_not_found", f"{reference!r} is not one cell, like {quoted(titles[0])}!B3") from None
    return workbook[title], cells


def search(workbook, cached, quote: str) -> list[str]:
    """Every cell whose shown value or formula is the quote, or holds it in its text."""
    needle = " ".join(quote.split()).casefold()
    hits: list[str] = []
    for ws in workbook.worksheets:
        values = cached[ws.title] if cached is not None else None
        for row in ws.iter_rows():
            for cell in row:
                if cell.value is None:
                    continue
                texts = [shown(cell.value)]
                if formula_of(cell.value) and values is not None:
                    texts.append(shown(values[cell.coordinate].value))
                if any(needle in " ".join(text.split()).casefold() for text in texts):
                    hits.append(f"{quoted(ws.title)}!{cell.coordinate}")
    return hits


class Writer:
    def __init__(self, request: dict):
        from openpyxl import load_workbook

        self.source = request["source"]
        self.output = request["output"]
        self.workbook = load_workbook(self.source)
        self._cached = None

    def cached(self):
        """Cached values, for quotes of a formula cell's result: loaded only when one is needed."""
        if self._cached is None:
            from openpyxl import load_workbook

            self._cached = load_workbook(self.source, data_only=True)
        return self._cached

    def locate(self, item: dict):
        quote = item.get("quote")
        reference = item.get("paragraph")
        if not reference:
            if not quote or quote == EMPTY:
                raise EditFailure("paragraph_not_found", "give the cell as paragraph, like Sales!B3")
            hits = search(self.workbook, self.cached(), quote)
            near = item.get("near")
            if near and len(hits) > 1:
                hits = [hit for hit in hits if near.casefold() in " ".join(self.row_text(hit)).casefold()] or hits
            occurrence = item.get("occurrence")
            if occurrence:
                if occurrence > len(hits):
                    raise EditFailure("occurrence_out_of_range", f"the quote is in {len(hits)} cell(s), not {occurrence}", hits[:10])
                hits = [hits[occurrence - 1]]
            if not hits:
                raise EditFailure("not_found", f"no cell holds {quote!r}: give the cell as paragraph, from read")
            if len(hits) > 1:
                raise EditFailure("ambiguous", f"{len(hits)} cells hold {quote!r}: give the cell as paragraph", hits[:10])
            reference = hits[0]
        ws, coordinate = target_cell(self.workbook, reference)
        return ws, coordinate

    def row_text(self, reference: str) -> list[str]:
        ws, coordinate = target_cell(self.workbook, reference)
        row = ws[coordinate].row
        return [shown(cell.value) for cell in ws[row]]

    def matches(self, ws, coordinate: str, quote: str | None) -> str:
        """How the quote matches the cell: 'whole', 'text' (inside its text) or 'empty'."""
        value = ws[coordinate].value
        if value is None:
            if quote in (None, "", EMPTY):
                return "empty"
            raise EditFailure("not_found", f"{quoted(ws.title)}!{coordinate} is empty: quote it as {EMPTY}")
        if quote is None:
            return "whole"
        current = [shown(value)]
        if formula_of(value):
            current.append(shown(self.cached()[ws.title][coordinate].value))
        folded = " ".join(quote.split()).casefold()
        if any(folded == " ".join(text.split()).casefold() for text in current):
            return "whole"
        if isinstance(value, str) and quote in value:
            return "text"
        raise EditFailure("not_found", f"{quoted(ws.title)}!{coordinate} holds {shown(value)!r}, not {quote!r}: quote the cell as read shows it")

    def save(self, applied: int) -> dict:
        if applied:
            receipt = self.workbook.save(self.output, receipt=True).to_dict()
        else:
            if self.source != self.output:
                shutil.copyfile(self.source, self.output)
            receipt = {}
        return receipt


def edit_cell(writer: Writer, edit: dict) -> dict:
    op = edit["op"]
    ws, coordinate = writer.locate(edit)
    how = writer.matches(ws, coordinate, edit.get("quote"))
    cell = ws[coordinate]
    old = cell.value
    new = edit.get("new") or ""
    if op == "replace":
        if how == "text":
            occurrences = old.count(edit["quote"])
            if occurrences > 1 and not edit.get("occurrence"):
                raise EditFailure("ambiguous", f"{edit['quote']!r} appears {occurrences} times in the cell: quote the whole value, or more of it")
            value = old.replace(edit["quote"], new, 1)
        else:
            value = typed(new) if new != "" else None
    elif op == "delete":
        value = old.replace(edit["quote"], "", 1) if how == "text" else None
    elif op == "insert_after":
        if how == "empty":
            raise EditFailure("not_found", "insert_after needs text to follow: to fill an empty cell, replace (empty) with the value")
        if how != "text" and not isinstance(old, str):
            raise EditFailure("refused", "insert_after adds text after a quote in a text cell: replace the whole value of a number, date or formula cell")
        value = old.replace(edit["quote"], edit["quote"] + new, 1) if how == "text" else old + new
    else:
        raise EditFailure("refused", f"unknown op {op!r}")
    if isinstance(value, str) and value == "":
        value = None
    cell.value = value
    return {
        "status": "applied",
        "paragraph": f"{quoted(ws.title)}!{coordinate}",
        "change": f"{quoted(ws.title)}!{coordinate}: {shown(old) or EMPTY!r} -> {shown(value) or EMPTY!r}",
    }


def failure(error: Exception) -> dict:
    if isinstance(error, EditFailure):
        return {"reason": error.reason, "message": error.message, "candidates": error.candidates}
    return {"reason": "refused", "message": f"{type(error).__name__}: {error}"}


def report(results: list[dict], receipt: dict, noun: str) -> dict:
    applied = sum(1 for r in results if r["status"] == "applied")
    lines = [f"{applied} of {len(results)} {noun}(s) applied; saved."]
    for r in results:
        label = f"{noun} {r[noun]}" if noun in r else noun
        if r["status"] == "applied":
            lines.append(f"{label}: applied {r.get('change', '')}".rstrip())
        else:
            line = f"{label}: FAILED {r['reason']}: {r['message']}"
            if r.get("candidates"):
                line += "\n    cells: " + ", ".join(r["candidates"])
            lines.append(line)
    cleared = [effect["cell"] for effect in receipt.get("derived_effects", []) if effect.get("kind") == "formula_cache_removed"]
    if cleared:
        shown_cells = ", ".join(cleared[:10]) + (f" and {len(cleared) - 10} more" if len(cleared) > 10 else "")
        lines.append(
            f"The save cleared {len(cleared)} formula(s)' cached value ({shown_cells}), since their inputs may have changed: "
            "Excel or LibreOffice recalculates them on open, and until then read shows their formulas."
        )
    if applied:
        lines.append("A workbook holds no tracked changes here: the edits are direct, so give their rationales in your reply.")
    if applied < len(results):
        lines.append(f"Resubmit only the failed {noun}(s), with path set to the saved file.")
    return {
        "text": "\n".join(lines),
        "details": {"results": results, "applied": applied, "failed": len(results) - applied,
                    "cells_changed": receipt.get("cells_changed", {}), "formula_caches_cleared": len(cleared)},
    }


def propose_edits(request: dict) -> dict:
    from openpyxl.errors import PaperRefusal

    writer = Writer(request)
    results = []
    for number, edit in enumerate(request["edits"]):
        try:
            results.append({"edit": number, **edit_cell(writer, edit)})
        except (EditFailure, PaperRefusal, ValueError, TypeError) as error:
            results.append({"edit": number, "status": "failed", **failure(error)})
    receipt = writer.save(sum(1 for r in results if r["status"] == "applied"))
    return report(results, receipt, "edit")


COMMANDS = {"read": read, "propose_edits": propose_edits}


def main() -> int:
    try:
        request = json.load(sys.stdin)
        command = COMMANDS.get(request.get("command"))
        if command is None:
            raise ValueError(f"the Excel adapter has no command {request.get('command')!r}")
        result = command(request)
        result.setdefault("details", {})["timing"] = {"python_ms": round((time.perf_counter() - STARTED) * 1000, 1)}
        print(json.dumps(result, ensure_ascii=False, default=str))
        return 0
    except ModuleNotFoundError as error:
        print(json.dumps({"error": f"This Recipe's Python has no {error.name}: the Excel adapter needs paper-xlsx"}))
        return 1
    except Exception as error:  # the tool reports it as the call's error
        print(json.dumps({"error": f"{type(error).__name__}: {error}"}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
