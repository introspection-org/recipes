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
- for a second review, the previous review's JSON and the commit it reviewed,
  whether it found blocking problems or passed and a CI repair followed.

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

Run at most two reviews of a change: the first, and one more, scoped to the
commits since the first: the fixes for its blocking problems and any CI
repair. If the second still fails, stop and report what is left.

## Ready

A pull request is ready for review only when both hold for its final commit:

- a passing review covers its code: no commit that changes code came after
  the last review that passed;
- CI on it is green.

Until then it stays a draft.

## Independence

Run the reviewer on a model from a different family than yours, so the
review doesn't share your blind spots.

## CI

- Every way out after the last review, a failed or interrupted one included,
  goes through the CI check on the final commit. Never mark a pull request
  ready straight from a review.
- Mark a pull request ready for review only once CI on the final commit is
  green and a passing review covers that commit's code (see Ready).
- Checks take a while to appear after a push. "No checks yet" is not "no
  CI": wait a bounded time for them to register. Conclude that no CI applies
  only with evidence, such as no workflow that a pull request triggers;
  otherwise report CI as pending and leave the pull request a draft.
- A watch command may not wait for checks that are not registered yet: on
  GitHub, `gh pr checks <pr> --watch` exits at once when there are none. So
  poll for registration against a deadline set from the elapsed time: list
  the checks (`gh pr checks <pr>`) every 15 to 30 seconds until they appear
  or the deadline passes. This is the one place a short wait between polls
  is allowed. Once checks exist, watch them to the end, failing fast
  (`gh pr checks <pr> --watch --fail-fast`).
- After every push, check the new head commit the same way: confirm the
  checks you watch ran on the final commit, not an earlier one.
- A CI repair is a code change, so a review must cover it. Commit it, then
  review it with the next review the cap leaves, scoped to the commits since
  the last reviewed one. Where you can, let CI finish on your fixes before
  that review, so one review covers both.
- Once the cap is used up, push no more commits that change code. A failing
  check stays failing: leave the pull request a draft and report to the
  person what is failing, and which commits no passing review covers.
- Bound the repair of a failing check: cap the fix attempts and the total
  time spent waiting on CI. When either runs out, stop, report what is
  failing, and leave the pull request a draft.
- Exempt a failure as pre-existing only with evidence: the same check
  failing the same way on the base branch. A failure that looks flaky is not
  exempt.
