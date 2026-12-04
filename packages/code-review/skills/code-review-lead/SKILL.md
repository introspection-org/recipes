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
  interrupted, not as a pass or a fail, and leave the pull request a draft.

## The cap

Run at most two reviews of a change: the first, and one more after you fix
its blocking problems. If the second still fails, stop and report what is
left.

## Independence

Run the reviewer on a model from a different family than yours, so the
review doesn't share your blind spots.

## CI

- Every way out after the last review, a failed or interrupted one included,
  goes through the CI check on the final commit. Never mark a pull request
  ready straight from a review.
- Mark a pull request ready for review only once CI on the final commit is
  green.
- Checks take a while to appear after a push. "No checks yet" is not "no
  CI": wait a bounded time for them to register. Conclude that no CI applies
  only with evidence, such as no workflow that a pull request triggers;
  otherwise report CI as pending and leave the pull request a draft.
- Bound the repair of a failing check: cap the fix attempts and the total
  time spent waiting on CI. When either runs out, stop, report what is
  failing, and leave the pull request a draft.
- Exempt a failure as pre-existing only with evidence: the same check
  failing the same way on the base branch. A failure that looks flaky is not
  exempt.
