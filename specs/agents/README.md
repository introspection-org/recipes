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
- `Blocked.tla`: a parent's wait on a run that reports itself blocked and waits for a reply. A wait
  on a blocked run returns at once, and a run that blocks ends a wait on it, so no wait deadlocks
  against a run waiting for that parent (`noWaitOnABlockedRun`); `Blocked_bug.cfg` reverts that.
  A row queued for a session slot is admitted only when it gets one, so none starts while another
  row is blocked (`noRowStartsWhileBlocked`); `Blocked_admit_bug.cfg` checks only at the queue.
  It stands apart from `Runtime.tla` because blocking adds no inbox state: the notice is a steer
  and the run's wait an ordinary inbox wait, both modelled there.
- `Durable.tla`: one AG-UI request served from a durable conversation
  (`src/ag-ui/durable-agent.ts`), with the client's connection and one other submission as its
  environment. It stands apart because that conversation is not Pi's session: its assumptions
  (D1 to D4, listed in the module) are about `pi-durable`, and
  `self-hosting/pi-durable/scripts/assumptions.mjs` checks them against a real one.
- `Startup.tla`: a session starting with a required MCP server that Pi's MCP support connects
  (`mcp.mode: codemode`, or a server behind a tool). Pi awaits each extension's `session_start` in
  turn, and its CLI loads Recipes before its built-in MCP extension, which connects only the servers
  registered when its own `session_start` runs. Recipes checks the server in `before_agent_start`,
  once every `session_start` has run, so a session never fails before Pi began to connect it
  (`noFailBeforePiConnects`), whatever the load order; `Startup_wait_bug.cfg` waits inside
  `session_start`, as the code did before Pi 1.10 changed the order. The first run starts only
  with the server connected (`failClosed`); `Startup_nocheck_bug.cfg` leaves the server to Pi.
  `test/pi-cli-spawn-mcp-codemode.test.ts` runs the real `pi` CLI in its load order.
- `today/`: a model of the inbox as it was before this machine (`InboxToday.tla`, `RuntimeToday.tla`),
  which the counterexamples below were found against. It is expected to fail where the inventory says.

Each check is a `.cfg` beside its spec, and `cases.tsv` is the inventory of what each must give:
`pass`, `pass (simulated)` for a sampled row, or the one invariant TLC must report violated. `check.sh` runs it and fails on any other
verdict, on an error, a timeout or running out of memory, and on a state count or depth that differs
where the inventory gives one. A row with a depth runs on one TLC worker, since several can report it one too high. A `_bug` config reverts a fix and must fail on its named invariant
(TLC exit 12); its `_fix` twin must pass. A witness must be violated too, showing the behaviour is reachable.

```sh
TLA_JAR=tla2tools.jar specs/agents/check.sh controls
```

The `specs` workflow runs on a pull request that changes `specs/**` or the runtime it models
(`src/child/**`, `src/agents.ts`, `src/batch/**`, `src/run-controller.ts`, `src/pi-extension.ts`,
`src/ag-ui/**`),
and on every push to main. It pins `tla2tools.jar` v1.8.0, a pre-release whose tag has been republished, by SHA-256, so a
changed asset fails until it is reviewed; it runs four groups in parallel:

- `exhaustive`: every reachable state of `Runtime.cfg`, two agents and four messages.
- `simulate`: `-simulate` over 50,000 traces of up to 30 steps, the quick check.
- `controls`: the `_bug` and `_fix` pairs, the witnesses and the `today/` models.
- `durable`: every `Durable.tla` case, apart so a change to the AG-UI source reports on its own.

Started by hand, it takes `traces`, `depth` and `check` (`all`, or one group):

```sh
gh workflow run specs.yml -f traces=1000000 -f check=simulate
```

TLC keeps its state queue on disk and runs on the JVM's default heap, a quarter of the runner's memory.
The `today/` state space is too large to exhaust, so its two rows that must pass are sampled with
`-simulate`; its violations are found exhaustively.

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

### The durable AG-UI source

Found in review, then modelled in `Durable.tla`; each has a `_bug` config that reverts its fix and
a test in `test/ag-ui-durable.test.ts`.

5. **A turn submitted for a client that had left** (`noTurnForAClientThatLeft`; `submit`). The
   connection closes while the watch opens or the host arms its wake-up, and the turn is submitted
   anyway. _Fix:_ ask before submitting.
6. **A disconnect during submission never acted on** (`leftClientIsActedOn`; `during`). It lands
   while the submission is being stored, finds no turn to stop, and nothing looks again.
   _Fix:_ ask again once the submission resolves.
7. **A disconnect stops a run that was there first** (`noEarlierTurnStopped`; `early`, `queued`).
   Aborting the conversation before this request's turn exists, or while it is only queued, stops
   whatever the conversation is running. _Fix:_ stop nothing until the turn is submitted, and
   withdraw a queued turn through its own submission.
8. **Another run's output reported as this one's** (`ownOutputOnly`, `finishedRunReadBack`;
   `report`, `retry`). A view shows whichever run is working, so a finished run retried while a
   later one streams reported the later one and was never read back. _Fix:_ a view counts only
   while it shows this request's run.

One behaviour the model shows is a property of the conversation, not a fault (`witness-later`):
stopping a run that has started means aborting the conversation, which withdraws what is queued
behind it (D3). So with a disconnect set to stop the run, a turn another client submitted after
this one goes with it. `self-hosting/pi-durable/scripts/conformance.mjs` runs the source against a
real conversation through these scenarios, the witness included.

Two more were modelling errors. The first Pi model said a steer queued during `agent_end` waits for the
next user turn; Pi's `AgentSession` gives it a fresh run (A5, pinned by a test against a real session).
So a steer reaching root during `agent_end` is not stranded, and is read before a later follow-up.

The property tests found one more against the first version of the machine: a wait whose signal had
already aborted ended without what was held. It is fixed, and kept in `test/fixtures/properties/`.

Closing a run drops what it held or had queued; that is what closing means, and the model does not count it.
