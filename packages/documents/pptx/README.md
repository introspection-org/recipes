# @introspection-ai/recipe-documents-pptx

The PowerPoint format for the Recipes [`documents` tool](../../../docs/documents/README.md):
`read` and `propose_edits` for `.pptx` files, on
[paper-pptx](https://github.com/paper-instruments/paper-pptx), an import-compatible fork of
python-pptx with anchored edits and package-preserving saves.

```json
{ "pi": { "documents": [{ "format": "pptx" }] } }
```

Recipes installs this package alongside itself (an `optionalDependencies` entry), so a
Recipe that declares the format without listing the package uses that copy, with its Python
environment. Declare it in `peerDependencies` (`"@introspection-ai/recipe-documents-pptx": ">=X.Y.Z"`), which says the
platform provides it. To pin an exact version, list `"@introspection-ai/recipe-documents-pptx": "X.Y.Z"` in
`dependencies` instead, and the Recipe's copy wins. `X.Y.Z` stands for a released version (`npm view @introspection-ai/recipe-documents-pptx version`): a peer takes an open floor, `>=X.Y.Z`, and a pin an exact version.

## read

Each slide's title and layout, its text blocks with ids (`[s2.3]` is slide 2's third block),
tables as GFM tables with the ids of their cells, and the speaker notes as `[s2.notes]`.
Charts and pictures are named, not read. `pages` picks slides; parts hold about 20,000
characters, end on a whole slide, and give the `offset` that continues.

## propose_edits

Replaces, deletes or inserts text inside one block: `paragraph` is the block id, `quote` the
words from `read`. A quote is matched after folding curly quotes, dashes and odd spaces, and
must appear once in its block; without `paragraph` it must appear in one block of the deck.
Edits go through paper-pptx's `replace_text_at`, which refuses a stale or ambiguous anchor,
and notes through `replace_notes_text`. The deck is saved with `patch_save`, so parts the edits
did not touch stay byte for byte.

A deck holds no tracked changes or comments here, so the edits are direct and each rationale is
reported, not saved. Adding or removing slides, shapes or table rows, chart data and `render`
are not registered.

## Python

`python/pptx_helper.py` runs in the shared environment every Python format shares: Recipes'
own `python/shared` project, with paper-pptx. paper-pptx keeps the `pptx` import name, so
python-pptx must never be installed beside it; the project constrains it out.
