# Agent runtime specs

TLA+ models of how Recipes moves messages between a session's agents, over Pi's session
as an environment Recipes does not change, checked by TLC.

- `Pi.tla`: Pi's session, with the assumptions read from Pi's source. `Runtime.tla` lists them,
  and `test/pi-session-assumptions.test.ts` checks them against a real Pi session.
- `Inbox.tla`: one agent's inbox as an explicit machine, the only path a message takes to its
  session. `src/child/messages.ts`'s `AgentInbox` implements it.
- `Runtime.tla`: the composition over N agents. The run lifecycle, session slots, waits,
  completion delivery and batches plug in here. With `Stops`, a turn opens and is prompted in two
  steps, and a close or an interrupt can land between them. `Bug` reverts one fix at a time.
- `today/`: a model of the inbox as it was before this machine (`InboxToday.tla`, `RuntimeToday.tla`),
  which the counterexamples below were found against. It is expected to fail where the inventory says.

Each check is a `.cfg` beside its spec, and `cases.tsv` is the inventory of what each must give:
`pass`, or the one invariant TLC must report violated. `check.sh` runs it and fails on any other
verdict, on an error, a timeout or running out of memory, and on a state count or depth that differs
where the inventory gives one. A `_bug` config reverts a fix and must fail on its named invariant
(TLC exit 12); its `_fix` twin must pass. A witness must be violated too, showing the behaviour is reachable.

```sh
TLA_JAR=tla2tools.jar specs/agents/check.sh controls
```

The `specs` workflow runs on a pull request that changes `specs/**` or the runtime it models
(`src/child/**`, `src/agents.ts`, `src/batch/**`, `src/run-controller.ts`, `src/pi-extension.ts`),
and on every push to main. It pins `tla2tools.jar` v1.7.4 by SHA-256 and runs three groups in parallel:

- `exhaustive`: every reachable state of `Runtime.cfg`, two agents and four messages.
- `simulate`: `-simulate` over 50,000 traces of up to 30 steps, the quick check.
- `controls`: the `_bug` and `_fix` pairs, the witnesses and the `today/` models.

Started by hand, it takes `traces`, `depth` and `check` (`all`, or one group):

```sh
gh workflow run specs.yml -f traces=1000000 -f check=simulate
```

TLC keeps its state queue on disk and runs on the JVM's default heap, a quarter of the runner's memory.

## The TLA+ is the Quint spec it replaces

These specs were Quint until #607, and `quint compile --target tlaplus` fed TLC. Checked by TLC on
CI's runner, the hand-written port reaches the same graph:

| Model | Quint export | TLA+ |
| --- | --- | --- |
| `Runtime.cfg`, `safe` | 487,469 distinct states, depth 23, no violation | 487,469 distinct states, depth 23, no violation |
| `today`, `inOrder`, `nothingStranded`, `nothingToAClosedRun` | violated | violated |
| `today`, `exactlyOnce` | no violation | no violation |
| `todayClosingAfterChain`, `nothingStrandedAtFinish` | violated | violated |
| `todayClosingAfterChain`, `rootNothingStranded` | no violation | no violation |

The export generated 4,218,053 states to the port's 2,266,733: Quint picks a message kind for every
action, not only for a send. Choosing it the same way, the port generates 4,218,053 too.
The `today/` state space is too large to exhaust, so its two rows that must pass are sampled with
`-simulate` as `quint run` sampled them; its violations are found exhaustively.

## Counterexamples, and what fixes each

Found against `today/RuntimeToday.tla`. The three that are real each have a test that fails before
the fix and passes after it (`test/agent-inbox-counterexamples.test.ts`, `test/agent-messages.test.ts`),
and a `_bug`/`_fix` pair in `cases.tsv`.

1. **A child's steer lost at finish** (`nothingStrandedAtFinish`; `takeback`). A steer reaches a busy
   child after Pi's last check for queued messages (A5), its run settles, its loop finds nothing held
   and no runs, and it finishes: the steer is never read. _Fix:_ a child's turn end takes back what its
   session holds unread (`clearQueue`) and its loop prompts with it; finishing closes the inbox only
   with nothing held.
2. **A message handed to a closed child** (`nothingToAClosedRun`, `nothingStranded`; `closed`). A
   message accepted while the child takes messages waits on the delivery chain; the child closes
   first, and the message goes to a session that never reads again. _Fix:_ closing is a command in
   the same queue, so it waits for what was accepted before it, and the inbox refuses anything after it.
3. **A wait reports a newer message ahead of a handed steer** (`inOrder`; `wait`). A steer is handed
   while the model produces a wait call; a follow-up arriving during the wait is its result, read
   before the steer Pi delivers after the tool call (A3). _Fix:_ a wait whose session still has a
   handed message to read queues what it holds behind it. A child's inbox asks its session; root's
   tracks what it handed until Pi's `message_end` reports it read (A8).
4. **A stopped turn prompted, or its messages lost** (`promptOnlyWhileRunning`, `exactlyOnce`;
   `stops`). A close or an interrupt lands after a turn takes its opening messages from the inbox
   and before it prompts. _Fix:_ recheck the stop after each inbox await, and end the turn with
   `turnEnded(unsent)`, which holds what it opened with. TLC then found that a steer handed in that
   window was taken back ahead of the older opening messages; `turnEnded` now holds them all in send order.

Two more were modelling errors. The first Pi model said a steer queued during `agent_end` waits for the
next user turn; Pi's `AgentSession` gives it a fresh run (A5, pinned by a test against a real session).
So a steer reaching root during `agent_end` is not stranded, and is read before a later follow-up.

The property tests found one more against the first version of the machine: a wait whose signal had
already aborted ended without what was held. It is fixed, and kept in `test/fixtures/properties/`.

Closing a run drops what it held or had queued; that is what closing means, and the model does not count it.
