# Batches of subagents

The `agent` tool's `batch` action runs one subagent for each row of a list,
all from one call. Use it when an agent has many independent pieces of work
for the same subagent role: one eval run per candidate and subject, one
review per file, one summary per document. Each row is an ordinary subagent
run of the session, so it shows in the agents widget, counts toward the
session's limit and can report with `send_message` while it works.

```ts
agent({
  action: "batch",
  name: "eval-runner",
  input: "@runs.jsonl",
  concurrency: 4,
});
```

It returns at once:

```text
Started batch batch-3f2a91c07b4e (eval-runner) [24 rows · 4 running · 20 queued] results: .pi/agents/batches/batch-3f2a91c07b4e/results.jsonl
```

## Rows

Rows use [`runBatch`](batch.md#input-format)'s format: a unique `custom_id`,
the `prompt` the subagent is asked, and optional `metadata`.

```jsonl
{"custom_id": "control-s301-au-film", "prompt": "Run this series and report as you go: ..."}
{"custom_id": "beliefs-rev-s301-au-film", "prompt": "Run this series and report as you go: ..."}
```

`input` is the rows themselves, or a `.jsonl` file of them, as `rows.jsonl`
or `@rows.jsonl`, relative to the workspace. A tool call has no stdin, so
`@-` is refused. A malformed row or a repeated `custom_id` is refused before
any row starts, with the line it is on.

Each row runs under its `custom_id` as its label, so the subagent is told its
name, and other agents of the session can message it by that name. A `cwd`
starts every row in that folder, as it does a single run, and a row's own
`cwd` overrides it for that row: one row per worktree. Every folder is checked
before any row starts. `input` and `directory` still resolve from the
session's working directory.

`model` and `thinking_level` start every row on a model the role allows and
at that thinking level, as they do a single run (see
[Choosing a run's model](agent-composition.md#choosing-a-runs-model)); the
batch's line names them (`batch <id> (reviewer on openai/gpt-6.2-astra) [...]`).
They apply to the whole batch, not per row: a batch is one role on one
configuration, and the same rows on another model are another batch, with
its own id and results, never resumed from the first. To compare models, run
one batch per model.

## Waiting and results

`wait: true` on the `batch` call starts the batch and waits in the same call;
`wait` with the batch id waits on one already started. Either ends when the
batch does, or when a message arrives or the call is aborted (the batch keeps
running), with a short summary and not every row's output:

```text
batch batch-3f2a91c07b4e (eval-runner) [24 rows · 23 succeeded · 1 failed · 0 already done] results: .pi/agents/batches/batch-3f2a91c07b4e/results.jsonl
```

Each row's result is appended to `results.jsonl` as it finishes, in
[`runBatch`'s results format](batch.md#results-format): read it for each
row's output. While a wait lasts, the call shows only its header, and the
running rows stay in the agents widget; when it ends, the call shows the
outcome counts, the rows' usage, each row's own plus what it reported, and the
results path. A row's completion is reported there, not announced to the
agent on its own. `status` with the batch id reads its counts at any time.

## Stopping a batch

`close` with the batch id drains it: no new row starts, and the rows running finish.

`close` with `stop: true` also steers each running row to end what it started and reply with what it has so far, then closes the rows still running after `grace_seconds` (default 60). A row that replies is recorded `succeeded`; one closed is recorded `canceled`, so a resume runs it again. Rows that never started stay unstarted.

## Pausing on fast failures

A batch whose rows keep failing fast, as when a service every row needs is
down, pauses rather than burning its queue: after `pause_after_failures` rows
in a row (default 3) each fail within `fast_failure_seconds` of starting
(default 60), it starts no new row. The rows running finish, the rest stay
queued, and the batch ends `paused` with the last row's error, which `status`
and a `wait` show:

```text
batch batch-3f2a91c07b4e (eval-runner) [24 rows · paused: GET /v1/runtimes 500 · 2 succeeded · 3 failed · 0 already done · 19 not started] results: ...
```

A success resets the count, and a row that fails after longer does not
count. `pause_after_failures: 0` never pauses. To resume, fix the cause and
start the same batch again (below).

## Rows that report their outcome

A row counts as succeeded when its run completes, whatever its reply says. A
subagent whose work can fail without its run failing, such as an eval runner
whose trials never ran, reports that with `send_message` and `deliver:
"failed"` before it finishes: its row is recorded `errored` with that reason,
counts toward the pause, and a resume runs it again. Rows that report nothing
are recorded as before.

A row that cannot carry on and wants its parent to decide sends `deliver:
"blocked"` with the reason: it waits for a reply, the batch starts no new row
while any row is blocked, and a `wait` on the batch returns at once with the
row's message; `status` shows `row <custom_id> blocked: <reason>`. `message`
with the batch id sends its text to every blocked row as the reply it waits
for; `message` with a row's run id answers that row alone, and `close` ends it.

## Resuming

Results go to `.pi/agents/batches/<batch id>/` in the workspace unless
`directory` names another folder. The batch id comes from the subagent role
and the input, so the same batch started again gets the same folder and
skips the rows that already succeeded.

## Reporting with `send_message`

A row is a subagent like any other, so it can tell the agent that started
the batch how it is going:

- `status`, for progress the person sees on the row's line, such as
  `night 2/3`, with optional `usage`: costs the agent nothing.
- `steer`, for something to decide on now: ends the agent's `wait` on the
  batch, which returns the message and says the batch is still running.
- `followUp`, for a milestone that can wait until the agent finishes its
  current work.
- `failed` and `blocked`, for the row's own outcome (above).

## Concurrency

Two limits apply. `concurrency` caps this batch's rows at once (default 8,
at most 32), and the session runs at most 4 subagents at once whatever
started them. Rows beyond either wait, shown as `queued`, and start as
others finish. A message to a queued row is held and given to it with its
first prompt.
