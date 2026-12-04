# @introspection-ai/recipe-code-review

A reviewer agent and the skills for a coding agent that has its changes
reviewed, for Recipes built on
[`@introspection-ai/recipes`](https://www.npmjs.com/package/@introspection-ai/recipes):

- `code-reviewer` (`pi.agents`): a base for a Recipe's reviewer subagent, with
  `thinking_level: medium`, the tools `read`, `bash`, `grep`, `find` and `ls`
  (no `edit` or `write`), the `code-review` skill, no subagents, and short
  instructions to review as that skill says. It sets no model.
- `code-review` (`pi.skills`): how a reviewer reviews a change it did not
  write: in its own detached worktree, running only the checks that cover the
  changed paths, and replying with a JSON verdict.
- `code-review-lead` (`pi.skills`): how the agent that wrote the change briefs
  the reviewer and acts on its reply.

Recipes installs this package alongside itself. A Recipe reads its agent and
skills only from a package it lists, so it lists this one as a peer, which
the platform provides:

```json
{
  "peerDependencies": {
    "@introspection-ai/recipe-code-review": ">=0.1.0"
  }
}
```

The reviewer derives from `code-reviewer` and sets `ai.model`, a model from a
different family than the lead's. Setting `ai.model` starts a fresh AI
configuration, so restate `thinking_level` with it:

```yaml
# agents/reviewer.yaml
name: reviewer
from: "@introspection-ai/recipe-code-review/code-reviewer"
ai: { model: openai/<model>, thinking_level: medium }
skills: [code-review, acme-standards] # optional: add domain skills (replaces the base list, so keep code-review)
system_instructions: { mode: append, content: "Also run acme's scanner…" }
```

```yaml
# agents/agent.yaml (the lead, which writes the change)
name: agent
ai:
  model: anthropic/<model>
tools: [read, bash, edit, write, grep, find, ls]
skills: [code-review-lead]
subagents: [reviewer]
```

`code-reviewer` is only a `from:` base: no session selects it and no
`subagents` list delegates to it. See
[A reviewer subagent](https://github.com/introspection-org/recipes/blob/main/docs/agent-composition.md#a-reviewer-subagent)
and [Shipping agents in a package](https://github.com/introspection-org/recipes/blob/main/docs/recipe-format.md#shipping-agents-in-a-package).
