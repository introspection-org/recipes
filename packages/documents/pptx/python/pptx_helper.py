"""PowerPoint helper for the Recipes `documents` tool, on paper-pptx (which imports as pptx).

python -I pptx_helper.py < request.json   ->   {"text": ..., "details": ...} or {"error": ...}

read: each slide's text blocks (paragraphs) with ids, s2.3 being slide 2's third block in
paper-pptx's inspection order, tables as GFM tables, and the speaker notes as s2.notes.
Paged by slide. propose_edits replaces text inside one block through paper-pptx's anchored
`replace_text_at`, which refuses a stale or ambiguous target, and saves with `patch_save`, so
parts it did not touch stay byte for byte. A deck has no tracked changes: the edit is direct.
"""

import json
import shutil
import sys
import time
from dataclasses import dataclass

STARTED = time.perf_counter()

TEXT_BUDGET = 20_000
# Blocks paper-pptx surveys without their text: one per chart, other graphic frame or mc:AlternateContent.
CONTAINERS = {"chart": "chart", "graphic": "graphic", "alternate-content": "alternate content"}
# Characters a quote may differ by and still match: curly quotes, dashes and odd spaces.
FOLD = str.maketrans({"\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": "-",
                      "\u00a0": " ", "\u2009": " ", "\u202f": " "})


class EditFailure(Exception):
    def __init__(self, reason: str, message: str, candidates: list[str] | None = None):
        super().__init__(message)
        self.reason = reason
        self.message = message
        self.candidates = candidates or []


@dataclass
class Block:
    id: str
    slide: int
    text: str
    anchor: object | None  # None for the notes
    kind: str
    shape: str
    shape_id: int | None
    placeholder: str | None
    level: int
    row: int | None = None
    column: int | None = None


def slide_blocks(prs, number: int) -> list[Block]:
    from pptx.inspect import inspect_text

    slide = prs.slides[number - 1]
    blocks = []
    for index, inspected in enumerate(inspect_text(slide).blocks, 1):
        locator = inspected.anchor.locator or {}
        blocks.append(Block(
            id=f"s{number}.{index}", slide=number, text=inspected.text or "", anchor=inspected.anchor,
            kind=("table" if locator.get("kind") == "table-cell" else "text" if locator.get("kind") == "shape"
                  else CONTAINERS.get(locator.get("kind") or inspected.container, locator.get("kind") or "graphic")),
            shape=inspected.shape_name or "", shape_id=locator.get("shape_id"), placeholder=inspected.placeholder_type,
            level=inspected.level or 0, row=locator.get("row"), column=locator.get("column"),
        ))
    notes = slide.read_notes_text() if slide.has_notes_slide else None
    if notes:
        blocks.append(Block(id=f"s{number}.notes", slide=number, text=notes, anchor=None, kind="notes", shape="notes",
                            shape_id=None, placeholder=None, level=0))
    return blocks


def cell(text: str) -> str:
    return text.replace("\\", "\\\\").replace("|", "\\|").replace("\n", "<br>")


def slide_lines(prs, number: int) -> list[str]:
    slide = prs.slides[number - 1]
    blocks = slide_blocks(prs, number)
    title = next((b.text for b in blocks if b.placeholder in ("TITLE", "CENTER_TITLE") and b.text.strip()), "")
    layout = slide.slide_layout.name if slide.slide_layout is not None else ""
    lines = [f"## Slide {number}" + (f": {title}" if title else "") + (f" (layout: {layout})" if layout else "")
             + (" (hidden)" if slide._element.get("show") == "0" else "")]
    index = 0
    while index < len(blocks):
        block = blocks[index]
        if block.kind == "table":
            group = [block]
            while index + 1 < len(blocks) and blocks[index + 1].kind == "table" and blocks[index + 1].shape_id == block.shape_id:
                index += 1
                group.append(blocks[index])
            grid: dict[tuple[int, int], list[str]] = {}
            for member in group:
                grid.setdefault((member.row or 0, member.column or 0), []).append(member.text)
            rows = max(r for r, _ in grid) + 1
            columns = max(c for _, c in grid) + 1
            lines.append(f"[{group[0].id}..{group[-1].id}] table {block.shape!r}, {rows}x{columns}, ids row by row:")
            for r in range(rows):
                lines.append("| " + " | ".join(cell("\n".join(grid.get((r, c), [""]))) for c in range(columns)) + " |")
                if r == 0:
                    lines.append("|" + "---|" * columns)
        elif block.kind == "notes":
            lines.append(f"[{block.id}] speaker notes: {block.text.strip()}")
        elif block.kind != "text":
            lines.append(f"[{block.id}] ({block.kind} {block.shape!r}: its text is not read)")
        elif block.text.strip():
            role = " (title)" if block.placeholder in ("TITLE", "CENTER_TITLE") else (
                " (subtitle)" if block.placeholder == "SUBTITLE" else "")
            lines.append(f"[{block.id}]{role} " + "  " * block.level + block.text)
        index += 1
    pictures = [shape.name for shape in slide.shapes if shape.shape_type is not None and shape.shape_type == 13]
    if pictures:
        lines.append(f"pictures: {', '.join(pictures)}")
    return lines


def slide_numbers(spec, total: int) -> list[int]:
    if not spec:
        return list(range(1, total + 1))
    numbers: list[int] = []
    for part in str(spec).replace(" ", "").split(","):
        if not part:
            continue
        first, _, last = part.partition("-")
        if not first.isdigit() or (last and not last.isdigit()):
            raise ValueError(f"pages takes slide numbers, like 2 or 1-3, not {part!r}")
        numbers += [n for n in range(max(int(first), 1), min(int(last or first), total) + 1) if n not in numbers]
    return numbers


def read(request: dict) -> dict:
    from pptx import Presentation

    prs = Presentation(request["path"])
    total = len(prs.slides)
    numbers = slide_numbers(request.get("pages"), total)
    offset = max(int(request.get("offset") or 0), 0)
    budget = int(request.get("budget") or TEXT_BUDGET)
    if offset and offset >= len(numbers):
        raise ValueError(f"offset {offset} is past the end: this read has {len(numbers)} slide(s)")
    lines: list[str] = []
    if offset == 0:
        lines.append(
            f"Deck: {total} slide(s). [s2.3] is slide 2's third text block and [s2.notes] its speaker notes: "
            "pass the id as paragraph, and quote from the text after it."
        )
    used = sum(len(line) + 1 for line in lines)
    next_offset = None
    for position in range(offset, len(numbers)):
        part = slide_lines(prs, numbers[position])
        size = sum(len(line) + 1 for line in part)
        if position > offset and used + size > budget:
            next_offset = position
            break
        lines += part
        used += size
    if next_offset is not None:
        rest = numbers[next_offset:]
        lines.append(f"[... more: slides {rest[0]}-{rest[-1]} not shown. Pass offset {next_offset} to continue, or pages to pick slides.]")
    return {"text": "\n".join(lines), "details": {"slides": total, "next_offset": next_offset}}


# --- propose_edits ----------------------------------------------------------------------------


def folded(text: str) -> str:
    return text.translate(FOLD)


def find_in(text: str, quote: str) -> list[int]:
    """Start positions of the quote in the text, matched after folding quotes, dashes and odd spaces."""
    haystack, needle = folded(text), folded(quote)
    starts, start = [], haystack.find(needle)
    while start != -1 and needle:
        starts.append(start)
        start = haystack.find(needle, start + 1)
    return starts


def every_block(prs) -> list[Block]:
    return [block for number in range(1, len(prs.slides) + 1) for block in slide_blocks(prs, number)]


def locate(prs, edit: dict) -> tuple[Block, str]:
    """The block the quote is in, and the quote as the block spells it."""
    quote = edit["quote"]
    wanted = edit.get("paragraph")
    if wanted:
        try:
            number = int(wanted.split(".", 1)[0].lstrip("s"))
            blocks = [b for b in slide_blocks(prs, number) if b.id == wanted]
        except (ValueError, IndexError):
            blocks = []
        if not blocks:
            raise EditFailure("paragraph_not_found", f"there is no block {wanted}: take the id from a fresh read")
        block = blocks[0]
        starts = find_in(block.text, quote)
        if not starts:
            raise EditFailure("not_found", f"{wanted} reads {block.text[:120]!r}, which does not hold the quote")
    else:
        hits = [(b, find_in(b.text, quote)) for b in every_block(prs) if b.kind in ("text", "table", "notes")]
        hits = [(b, s) for b, s in hits if s]
        near = edit.get("near")
        if near and len(hits) > 1:
            hits = [(b, s) for b, s in hits if find_in(b.text, near)] or hits
        if not hits:
            raise EditFailure("not_found", "no text block holds the quote: copy it from a fresh read")
        if len(hits) > 1 and not edit.get("occurrence"):
            raise EditFailure("ambiguous", f"{len(hits)} blocks hold the quote: pass paragraph", [b.id for b, _ in hits[:10]])
        if edit.get("occurrence"):
            if edit["occurrence"] > len(hits):
                raise EditFailure("occurrence_out_of_range", f"the quote is in {len(hits)} block(s)", [b.id for b, _ in hits])
            hits = [hits[edit["occurrence"] - 1]]
        block, starts = hits[0]
    if len(starts) > 1:
        raise EditFailure("ambiguous", f"the quote appears {len(starts)} times in {block.id}: quote more of it")
    return block, block.text[starts[0]: starts[0] + len(quote)]


def apply_edit(prs, edit: dict) -> dict:
    from pptx.edit import replace_text_at

    op = edit["op"]
    block, raw = locate(prs, edit)
    new = edit.get("new") or ""
    if op == "replace":
        replacement = new
    elif op == "delete":
        replacement = ""
    elif op == "insert_after":
        if not new:
            raise EditFailure("refused", "insert_after needs new text")
        replacement = raw + new
    else:
        raise EditFailure("refused", f"unknown op {op!r}")
    if block.kind == "notes":
        slide = prs.slides[block.slide - 1]
        slide.replace_notes_text(block.text.replace(raw, replacement, 1))
    else:
        replace_text_at(prs, block.anchor, raw, replacement)
    return {"status": "applied", "paragraph": block.id, "change": f"{block.id}: {raw[:70]!r} -> {replacement[:70]!r}"}


def failure(error: Exception) -> dict:
    if isinstance(error, EditFailure):
        return {"reason": error.reason, "message": error.message, "candidates": error.candidates}
    return {"reason": "refused", "message": f"{type(error).__name__}: {error}"}


def propose_edits(request: dict) -> dict:
    from pptx import Presentation
    from pptx.errors import PaperRefusal
    from pptx.package import patch_save

    source, output = request["source"], request["output"]
    prs = Presentation(source)
    results = []
    for number, edit in enumerate(request["edits"]):
        try:
            results.append({"edit": number, **apply_edit(prs, edit)})
        except (EditFailure, PaperRefusal, ValueError) as error:
            results.append({"edit": number, "status": "failed", **failure(error)})
    applied = sum(1 for r in results if r["status"] == "applied")
    if applied:
        patch_save(source, prs, output)
    elif source != output:
        shutil.copyfile(source, output)
    lines = [f"{applied} of {len(results)} edit(s) applied; saved."]
    for r in results:
        if r["status"] == "applied":
            lines.append(f"edit {r['edit']}: applied {r['change']}")
        else:
            line = f"edit {r['edit']}: FAILED {r['reason']}: {r['message']}"
            if r.get("candidates"):
                line += "\n    blocks: " + ", ".join(r["candidates"])
            lines.append(line)
    if applied:
        lines.append("A deck holds no tracked changes or margin comments here: the edits are direct, so give their rationales in your reply.")
    if applied < len(results):
        lines.append("Resubmit only the failed edit(s), with path set to the saved file.")
    return {"text": "\n".join(lines), "details": {"results": results, "applied": applied, "failed": len(results) - applied}}


COMMANDS = {"read": read, "propose_edits": propose_edits}


def main() -> int:
    try:
        request = json.load(sys.stdin)
        command = COMMANDS.get(request.get("command"))
        if command is None:
            raise ValueError(f"the PowerPoint adapter has no command {request.get('command')!r}")
        result = command(request)
        result.setdefault("details", {})["timing"] = {"python_ms": round((time.perf_counter() - STARTED) * 1000, 1)}
        print(json.dumps(result, ensure_ascii=False, default=str))
        return 0
    except ModuleNotFoundError as error:
        print(json.dumps({"error": f"This Recipe's Python has no {error.name}: the PowerPoint adapter needs paper-pptx"}))
        return 1
    except Exception as error:  # the tool reports it as the call's error
        print(json.dumps({"error": f"{type(error).__name__}: {error}"}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
