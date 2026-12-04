# Skills

**Audience: agents.** Each folder here is a skill the Recipes host offers to
the model in a running Recipe. Skills ship in the npm package because the
host reads them at run time. There are two kinds.

**Tool skills** tell the model how to use a tool well. The host offers one
when an agent selects the tool it belongs to, for example `documents/` when an
agent selects `documents`. Each is wired to its tool in code, by path, and no
Recipe lists it in `skills`.

**Package skills** are ordinary skills a Recipe's agent selects by name, like
the Recipe's own. They are the only folders `package.json#pi.skills` names:

- `code-review/`: how a reviewer subagent reviews a change it did not write.
- `code-review-lead/`: how the agent that wrote a change briefs that reviewer
  and acts on its reply.

A Recipe that lists `@introspection-ai/recipes` in `peerDependencies` selects
one with `skills: [code-review]` on an agent (see
[A reviewer subagent](../docs/agent-composition.md#a-reviewer-subagent)). A
new package skill joins `pi.skills`; a new tool skill must not.

A format or provider package ships guidance for one kind of work as a profile
in its own package (`packages/documents/docx/profiles/`), not here.

Developers building a Recipe or a host read [the docs](../docs/) instead.
