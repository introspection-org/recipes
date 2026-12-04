# Skills

**Audience: agents.** Each folder here is a skill the Recipes host offers to
the model in a running Recipe when an agent selects the tool it belongs to,
for example `documents/` when an agent selects `documents`, and `review/`
with the `agent` tool. A skill tells the model how to use a tool well. It
ships in the npm package because the host reads it at run time; the built-in
reviewer's prompt also inlines `review/` and has it follow "Doing a review".

A format or provider package ships guidance for one kind of work as a profile
in its own package (`packages/documents/docx/profiles/`), not here.

Skills an agent selects by name, rather than with a tool, ship in a package's
`pi.skills`, not here: the code-review skills are in the companion
[`packages/code-review`](../packages/code-review/), with the `code-reviewer`
agent a Recipe derives its reviewer from.

Developers building a Recipe or a host read [the docs](../docs/) instead.
