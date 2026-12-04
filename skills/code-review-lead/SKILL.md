---
name: code-review-lead
description: How to start a reviewer subagent on a code change you made, and what to do with its reply. Load it before asking a reviewer to review your commits.
---

# Leading a code review

You wrote a change and start a reviewer subagent to check it. The reviewer
follows the `code-review` skill: it changes nothing, works in its own
worktree, and replies with JSON.

## The brief

Start the reviewer with a brief that holds:

- the intent: what the change is for, or the card or issue it delivers;
- the base and head commits;
- a worktree path for the reviewer, outside your own worktree, such as a
  sibling folder;
- the pull request link, if there is one;
- the checks that cover the changed paths, as commands;
- results you already have, such as checks that passed on code the change
  leaves alone;
- for a second review, the previous review's JSON and the commit it reviewed.

## The reply

- Confirm each problem against the code before acting on it. A reviewer can
  be wrong.
- Fix only the confirmed blocking problems, as new commits. Never rewrite or
  force-push what the reviewer saw.
- List the minor problems for the person rather than fixing them unasked.

## The cap

Run at most two reviews of a change: the first, and one more after you fix
its blocking problems. If the second still fails, stop and report what is
left.

## Independence and CI

- Run the reviewer on a model from a different family than yours, so the
  review doesn't share your blind spots.
- Mark a pull request ready for review only once CI is green.
