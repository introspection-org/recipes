# introspection-recipe-check for Python

Native Python bindings for the pure, I/O-free
`introspection-recipe-check` validation engine.

```python
from introspection_recipe_check import check_recipe_files

report = check_recipe_files(
    {
        "files": [
            {
                "path": "package.json",
                "content": '{"name":"demo","pi":{}}',
            }
        ]
    }
)
```

The binding performs no filesystem I/O. Paths are relative to the Recipe root,
and missing `content` means the host supplied file identity without source
text.

`list_recipe_suggestions(snapshot)` returns the same snapshot's suggestions:
the prompt templates marked `suggest` (`true`, or a list of agent names), in
file order, as `Suggestion` values
(`name`, `description`, `argument_hint`, `text`, `placeholders` and `agents`,
which is `None` when every agent offers it). Pass `agent="<name>"` for only
the suggestions that agent offers. It
reads them exactly as `listRecipeSuggestions` in `@introspection-ai/recipes`
does, so a host can offer them (as chat chips, say) without starting Pi.

`adopt_recipe(snapshot, name, *, description=None, repositories=None)` adopts a
cloned plain Recipe under `name`: it renames the manifest, sets the package's
name and version, and writes `repositories` into the manifest's
`runtime.github.repositories`. See
[Adopting a plain Recipe](https://github.com/introspection-org/recipes/blob/main/docs/recipe-templates.md#adopting-a-plain-recipe).
