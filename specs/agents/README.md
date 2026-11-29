# Agent runtime specs

Quint models of how Recipes moves messages between a session's agents, over Pi's session
as an environment Recipes does not change.

- `pi.qnt`: Pi's session, with the assumptions read from Pi's source (listed in `runtime.qnt`
  and pinned by `test/pi-session-assumptions.test.ts`).
- `inbox.qnt`: one agent's inbox as an explicit machine, the only path a message takes to its session.
- `runtime.qnt`: the composition over N agents. The run lifecycle, session slots, waits,
  completion delivery and batches plug in here.
- `today/`: models of today's code, which the counterexamples below were found against.

Run the simulator (no Java on the machine, so not `quint verify`):

```sh
npx @informalsystems/quint@0.35.0 run specs/agents/runtime.qnt --main=agents --invariant=safe --max-steps=30 --max-samples=50000
npx @informalsystems/quint@0.35.0 run specs/agents/today/runtime_today.qnt --main=today --invariant=inOrder --max-steps=30 --max-samples=50000
```

## Counterexamples in today's inbox

Found by `quint run` against `today/runtime_today.qnt`; each is a real path in the code at #603's head.

1. **A child's steer lost at finish** (`nothingStrandedAtFinish`). A steer reaches a busy child after Pi's
   last steering poll (A4); the child's run ends, its delegated loop finds nothing held and no runs, and the
   run finishes. The steer sits in Pi's queue and is never read; the sender was told it was sent.
2. **Root's steer waits for the next user turn** (`rootNothingStranded`). A steer reaches root during
   `agent_end`, while Pi still streams (A5): it is queued, root goes idle with nothing held, and nothing
   starts a turn to read it.
3. **Root reads a newer message first** (`inOrder`). As in 2, then a follow-up reaches idle root, which
   starts a turn with it as the prompt; Pi reads the queued steer after the prompt (A2).
4. **A message handed to a closed child** (`nothingToAClosedRun`, `nothingStranded`). A message accepted
   while the child takes messages waits on the delivery chain; the child closes before the chain reaches it,
   and it is handed to a session that will never read it.
5. **A wait reports a newer message ahead of a handed steer** (found in the first target design, and true of
   today's code). A steer is handed while the model produces a wait call; a follow-up arriving during the
   wait is its result, read before the steer Pi delivers after the tool call. The target's `waitEnded`
   queues what is held behind it instead.

Closing a run drops what it held or had queued; that is close's meaning, not counted above.
