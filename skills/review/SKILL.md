---
name: review
description: How to have a change you made reviewed with the agent tool's review action, and what to do with the reviewer's reply. Read it before you start a review.
---

# Review

You wrote a change and start a reviewer to check it with the `agent` tool:

```json
{ "action": "review", "prompt": "<the brief>", "model": "<provider>/<model_id>" }
```

The reviewer changes nothing and has your read tools, never more: whichever
of `read`, `bash`, `grep`, `find` and `ls` you have. It runs commands in its
own worktree only when you have `bash`. It replies with JSON (a `verdict` of
`pass` or `fail`, the `checks` it ran, the `problems` it found and what it
could not verify). It runs like any child:
`wait: true` returns the reply in the same call, or wait, message and close
take the run id it returns.

## The model

Run the reviewer on a model from a different family than yours, so the
review doesn't share your blind spots. Omit `model` only when the default
already is one. `thinking_level` defaults to `medium`.

## The brief

The reviewer knows only what the brief says. Give it:

- the intent: what the change is for, or the card or issue it delivers;
- the base and head commits;
- a worktree path for the reviewer, outside your own worktree, such as a
  sibling folder;
- the pull request link, if there is one;
- the checks that cover the changed paths, as commands;
- results you already have, such as checks that passed on code the change
  leaves alone;
- for a second review, the previous review's JSON and the commit it reviewed;
- when you have no `bash`, the changed files and where to read them: the
  reviewer has no shell either, so it reads only what the brief names and
  runs no checks;
- when you have no read tools at all, the diff itself: the reviewer can read
  nothing either, so it reviews the brief alone.

Choose the checks from the commits, not from your working tree: take the
changed paths from `git diff --name-only <base>...<commit>` for the first
review, and from `git diff --name-only <reviewed>..<commit>` for a second.
Say in the brief that the reviewer derives them the same way, never from a
working-tree diff.

## The reply

- Confirm each problem against the code before acting on it. A reviewer can
  be wrong.
- Fix only the confirmed blocking problems, as new commits. Never rewrite or
  force-push what the reviewer saw.
- List the minor problems for the person rather than fixing them unasked.
- When the reviewer is blocked or returns no reply, record the review as
  interrupted, not as a pass or a fail.

## The cap

Run at most two reviews of a change: the first, and one more, scoped to the
commits since the first: the fixes for its blocking problems and any CI
repair. If the second still fails, stop and report what is left.

## Ready

A change is ready only when a passing review covers its final commit's code,
no commit that changes code came after the last review that passed, and CI
on that commit is green. A CI repair is a code change, so a review must cover
it too. Exempt a failing check as pre-existing only with evidence: the same
check failing the same way on the base branch.
