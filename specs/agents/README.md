# Agent runtime specs

Quint models of how Recipes moves messages between a session's agents, over Pi's session
as an environment Recipes does not change.

- `pi.qnt`: Pi's session, with the assumptions read from Pi's source. `runtime.qnt` lists them,
  and `test/pi-session-assumptions.test.ts` checks them against a real Pi session.
- `inbox.qnt`: one agent's inbox as an explicit machine, the only path a message takes to its
  session. `src/child/messages.ts`'s `AgentInbox` implements it.
- `runtime.qnt`: the composition over N agents. The run lifecycle, session slots, waits,
  completion delivery and batches plug in here.
- `today/`: a model of the inbox as it was before this machine, which the counterexamples below
  were found against. It is expected to fail, so CI does not run it.

Run the simulator (CI runs the first; `specs-verify` model-checks it with Apalache, which needs Java):

```sh
npx @informalsystems/quint@0.35.0 run specs/agents/runtime.qnt --main=agents --invariant=safe --max-steps=30 --max-samples=50000
npx @informalsystems/quint@0.35.0 run specs/agents/today/runtime_today.qnt --main=today --invariant=inOrder --max-steps=30 --max-samples=50000
```

## Counterexamples, and what fixes each

Found by `quint run` against `today/runtime_today.qnt`. Each has a test that fails on the code before
the machine and passes with it.

1. **A child's steer lost at finish** (`nothingStrandedAtFinish`). A steer reached a busy child after
   Pi's last steering poll (A4); its run ended, its loop found nothing held and no runs, and it finished.
   The steer was never read. *Fix:* a child's turn end takes back what its session holds unread
   (`clearQueue`) and its loop prompts with it; finishing closes the inbox only with nothing held.
2. **Root's steer waits for the next user turn** (`rootNothingStranded`). A steer reached root during
   `agent_end`, while Pi still streams (A5), and was queued; root went idle with nothing to start a
   turn. *Fix:* root holds messages from its turn's end until it is idle; when Pi still holds unread
   messages at `agent_end`, the idle delivery wakes root with a turn of its own, which reads them first.
3. **Root reads a newer message first** (`inOrder`). As in 2, then a follow-up reached idle root and
   became the prompt of a new turn, read before the queued steer (A2). *Fix:* as in 2; the follow-up
   is held behind the wake.
4. **A message handed to a closed child** (`nothingToAClosedRun`). A message accepted while the child
   took messages waited on the delivery chain; the child closed first, and the message went to a session
   that never reads again. *Fix:* closing is a command in the same queue, so it waits for what was
   accepted before it, and the inbox refuses anything after it.
5. **A wait reports a newer message ahead of a handed steer**. A steer was handed while the model
   produced a wait call; a follow-up arriving during the wait was its result, read before the steer Pi
   delivers after the tool call. Found in the first version of `inbox.qnt`, and true of the earlier
   code. *Fix:* a wait whose session still has a handed message to read queues what it holds behind it.

Closing a run drops what it held or had queued; that is what closing means, and the model does not count it.

## Results

`quint run`, 50,000 traces of up to 30 steps, two agents and four messages:

| Model                                    | Invariant                                                    | Result                    |
| ---------------------------------------- | ------------------------------------------------------------ | ------------------------- |
| `runtime.qnt`                            | `safe` (in order, exactly once, nothing read closed or stranded) | no violation          |
| `runtime.qnt`                            | `noAgentReadsThree`, `noWaitReportsAMessage` (reachability)  | violated, as they should be |
| `today/runtime_today.qnt`                | `inOrder`, `nothingStranded`, `nothingToAClosedRun`          | violated (3, 2 and 4)     |
| `today/runtime_today.qnt`, close waits for the chain | `nothingStrandedAtFinish`, `rootNothingStranded` | violated (1 and 2)   |
| `today/runtime_today.qnt`                | `exactlyOnce`                                                | no violation              |
