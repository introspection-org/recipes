# Agent runtime specs

Quint models of how Recipes moves messages between a session's agents, over Pi's session
as an environment Recipes does not change.

- `pi.qnt`: Pi's session, with the assumptions read from Pi's source. `runtime.qnt` lists them,
  and `test/pi-session-assumptions.test.ts` checks them against a real Pi session.
- `inbox.qnt`: one agent's inbox as an explicit machine, the only path a message takes to its
  session. `src/child/messages.ts`'s `AgentInbox` implements it. Its operators are named `on…`
  and imported unqualified: Quint flattens the spec to export it, and cannot resolve a qualified import.
- `runtime.qnt`: the composition over N agents. The run lifecycle, session slots, waits,
  completion delivery and batches plug in here.
- `today/`: a model of the inbox as it was before this machine, which the counterexamples below
  were found against. It is expected to fail, and CI checks that it fails where the table below says.

The `specs` workflow runs on a pull request that changes `specs/**` or the runtime it models
(`src/child/**`, `src/agents.ts`, `src/batch/**`, `src/run-controller.ts`, `src/pi-extension.ts`):

- `quint run` samples 50,000 traces of up to 30 steps.
- TLC checks every reachable state of the TLA+ that `quint compile --target tlaplus` writes. This
  is the exhaustive check: on CI's runner it found no violation in any of the 487,469 distinct states
  (4,218,053 generated, depth 23), in 17 s with a peak resident set of 1.6 GB on the JVM's default heap ([run 46227671361](https://github.com/introspection-org/recipes/actions/runs/46227671361)). TLC
  keeps its state queue on disk and runs on the JVM's default heap, a quarter of the runner's memory;
  if it runs out, the job says to shrink the constants or pass `-XX:MaxRAMPercentage=75`. Apalache's
  `quint verify`, which is bounded, did not finish 8 steps in 20 minutes there, and the state graph is
  23 deep, so it is not used.
- The `today/` models are the negative examples: `quint run` must find each violation the table
  below lists for them, and no other, or the step fails.

All three also run on every push to main, with no path filter. Started by hand, it takes `samples` and `run_steps` for `quint run` (`samples` defaults to 500,000,
about 100 s on CI's runner) and `check` (`both`, `run` or `tlc`):

```sh
gh workflow run specs.yml -f samples=1000000 -f check=run
```

`quint run` measured about 4,900 traces a second on CI's runner (10.3 s for 50,000), and about
73,000 on an M-series Mac (7.9 s for 500,000).

```sh
npx @informalsystems/quint@0.35.0 run specs/agents/runtime.qnt --main=agents --invariant=safe --max-steps=30 --max-samples=50000
npx @informalsystems/quint@0.35.0 run specs/agents/today/runtime_today.qnt --main=today --invariant=inOrder --max-steps=30 --max-samples=50000
```

## Counterexamples, and what fixes each

Found by `quint run` against `today/runtime_today.qnt`. The three that are real each have a test that
fails on main and passes here (`test/agent-inbox-counterexamples.test.ts`, `test/agent-messages.test.ts`).

1. **A child's steer lost at finish** (`nothingStrandedAtFinish`). A steer reaches a busy child after
   Pi's last check for queued messages (A5), its run settles, its loop finds nothing held and no runs,
   and it finishes: the steer is never read. _Fix:_ a child's turn end takes back what its session
   holds unread (`clearQueue`) and its loop prompts with it; finishing closes the inbox only with
   nothing held.
2. **A message handed to a closed child** (`nothingToAClosedRun`, `nothingStranded`). A message
   accepted while the child takes messages waits on the delivery chain; the child closes first, and the
   message goes to a session that never reads again. _Fix:_ closing is a command in the same queue,
   so it waits for what was accepted before it, and the inbox refuses anything after it.
3. **A wait reports a newer message ahead of a handed steer** (`inOrder`). A steer is handed while the
   model produces a wait call; a follow-up arriving during the wait is its result, read before the
   steer Pi delivers after the tool call (A3). _Fix:_ a wait whose session still has a handed message
   to read queues what it holds behind it. A child's inbox asks its session; root's tracks what it
   handed until Pi's `message_end` reports it read (A8).

Two more were modelling errors. The first Pi model said a steer queued during `agent_end` waits for the
next user turn; Pi's `AgentSession` gives it a fresh run (A5, pinned by a test against a real session).
So a steer reaching root during `agent_end` is not stranded, and is read before a later follow-up.

The property tests found one more against the first version of the machine: a wait whose signal had
already aborted ended without what was held. It is fixed, and kept in `test/fixtures/properties/`.

Closing a run drops what it held or had queued; that is what closing means, and the model does not count it.

## Results

`quint run`, 50,000 traces of up to 30 steps, two agents and four messages:

| Model                                                | Invariant                                                        | Result                      |
| ---------------------------------------------------- | ---------------------------------------------------------------- | --------------------------- |
| `runtime.qnt`                                        | `safe` (in order, exactly once, nothing read closed or stranded) | no violation                |
| `runtime.qnt`                                        | `noAgentReadsThree`, `noWaitReportsAMessage` (reachability)      | violated, as they should be |
| `today/runtime_today.qnt`                            | `inOrder`, `nothingStranded`, `nothingToAClosedRun`              | violated (3, 2 and 2)       |
| `today/runtime_today.qnt`, close waits for the chain | `nothingStrandedAtFinish`                                        | violated (1)                |
| `today/runtime_today.qnt`, close waits for the chain | `rootNothingStranded`                                            | no violation                |
| `today/runtime_today.qnt`                            | `exactlyOnce`                                                    | no violation                |
