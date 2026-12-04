# Recipe templates

A template repository declares ordered variables in `template.yaml` and keeps
its generated files under `template/`. Without `template.yaml`, the whole
repository is the payload, even if it contains a directory named `template/`. Only files ending in `.tmpl` have their
contents rendered; the suffix is removed. Paths are rendered too. Other content
is passed through as supplied by the snapshot host.

`{{ name }}` inserts a value as raw text. For YAML or JSON values, use an explicit
encoding without surrounding quotes:

```yaml
name: {{ name | yaml }}
```

```json
{"name": {{ name | json }}}
```

Both encodings serialize the typed value as JSON, which is also valid YAML.
Strings are quoted and escaped; booleans and integers retain their types. These
are serialization options, not an expression language. Unknown variables and
encodings fail rendering, and inserted values are never rendered again.

A variable's `when` must refer to an earlier boolean variable. A false condition
suppresses the requirement for a supplied value; it does not remove the binding.
Defaults still apply, otherwise inactive values render as empty strings, false,
or zero according to their type.

Generated paths must be nonempty relative paths using `/`, with no parent or
current-directory components, drive prefixes, backslashes, control characters,
or `.git` components. Windows device names, trailing dots/spaces, and
Windows-invalid filename characters are rejected on every host. Duplicate files and file/directory conflicts, including
implicit parent directories, are rejected before returning a snapshot.

`ensure_identity` validates the Runtime slug and parses YAML and JSON before
updating identity. It decodes the manifest's package path as YAML. Documents
whose identity already matches are preserved; modified identity documents are
reserialized and may lose comments or change formatting. Invalid or unread
identity documents fail rather than silently skipping the update.

## Adopting a plain Recipe

A Recipe repository is a starting point without being a template: it is a
valid, runnable Recipe whose identity is the template's. `adopt_recipe` takes a
snapshot of a clone and gives it a new name, replacing exactly:

- the manifest's `name:` and `path:`, moving it to `.introspection/<name>.yaml`
  (any other file in `.introspection/` goes with the old one);
- `package.json`'s `name`, and its `version`, which restarts at `0.1.0`;
- in the package's `README.md`, each whole-token occurrence of the old `name:`
  (`coding-agent` in `--runtime coding-agent`, not in `pi-coding-agent`);
- with a description given, the manifest's `description:` and `package.json`'s
  `description`, added where absent;
- with repositories given (`owner/name`), the manifest's
  `runtime.github.repositories`, creating `runtime.github` where absent.

The template's `.git` is dropped. Edits are textual, so comments, key order and
formatting survive; a manifest whose `runtime` or `github` is in flow style
(`{ ... }`) is reserialized to add repositories, and loses its comments. The
name follows the Runtime slug rule (lowercase letters, digits and single
hyphens, at most 63 characters). A snapshot with more than one manifest, or a
manifest without `name:` and `path:`, is refused. Without a manifest, only the
root `package.json` is adopted, the host writes the manifest, and asking for
repositories is refused.

```python
from introspection_recipe_check import adopt_recipe, load_recipe_dir

recipe = adopt_recipe(
    load_recipe_dir("./starter-clone"),
    "invoice-triage",
    description="Triage incoming invoices",
    repositories=["acme/api"],
)
```

In Rust, `adopt::adopt_recipe(&files, name, &AdoptOptions { .. })` also takes a
`recipe_path`: where the Recipe sits inside an existing repository. The
manifest's `path:` is rebased onto it, and the host moves the manifest to the
repository root.

The Python directory loader excludes symlinks, `.git` files, and dependency/build
directories at every depth. It rejects UNC/device paths and remote `file://`
hosts before probing the filesystem. On Windows, local drive URLs such as
`file:///C:/templates/x` are converted to native drive paths. Files that cannot be read as UTF-8 remain
unread entries; a host needing binary payloads must preserve their bytes itself.
