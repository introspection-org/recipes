# Quint, TLA+ and P on root's inbox

One small model in three tools, measured by `.github/workflows/spec-compare.yml`, to decide whether
Quint was the right tool for `specs/agents/` before more of the runtime is modelled there. For
discussion, not for merge.

## The model

Root's inbox over Pi's session, cut to what #607's counterexample 3 needs: _a wait reports a newer
message ahead of an unread steer_. A steer reaches root while the model produces an `agent` wait call,
so Pi queues it unread (A3); a later message arrives during the wait and becomes its result, which the
model reads at once; Pi delivers the steer after the tool call. Root reads 2 before 1.

Six variables (`streaming`, `inTool`, `steerQ`, `held`, `seen`, `nextId`), six actions (`send`,
`turnStarted`, `modelStep`, `waitStarted`, `waitEnded`, `runEnded`) and one invariant: root reads
messages in the order they were sent. Every message is a steer, and A4 and A5 (agent_end, the session
settling) are folded into `runEnded`. The two variants differ only in `waitEnded`:

- `today` reads the wait's result at once, and must violate the invariant (3 messages).
- `fixed` is `inbox.qnt`'s `waitEnded`: with an unread steer, it steers the result in behind it. It
  must hold, at 2, 3, 4, 6 and 8 messages.

| Tool           | Files                                              | Lines (code, without comments)                                                   |
| -------------- | -------------------------------------------------- | -------------------------------------------------------------------------------- |
| Quint          | `quint/root.qnt`, `today.qnt`, `fixed.qnt`         | 49                                                                               |
| TLA+ (PlusCal) | `tla/Root.tla`, one `.cfg` per run                 | 47 of PlusCal, plus 47 of the translation `pcal.trans` writes into the same file |
| P              | `p/PSrc/Root.p`, `PSpec/InOrder.p`, `PTst/Tests.p` | 139                                                                              |

P is three times the size because its state lives inside machines that exchange events: Pi's steps
are self-sent ticks choosing among enabled actions, another machine sends the messages, and since a
machine's queue is FIFO, root needs an explicit yield or a message can never land between two steps.

## The key action side by side

`waitEnded`, the one line that differs between `today` and `fixed`:

```quint
// Quint
action waitEnded = all {
  inTool,
  inTool' = false, held' = List(),
  if (FIXED and steerQ.length() > 0) all { steerQ' = steerQ.concat(held), seen' = seen }
  else all { steerQ' = steerQ, seen' = seen.concat(held) },
  streaming' = streaming, nextId' = nextId,
}
```

```tla
\* PlusCal, one branch of the step's `either`
or \* waitEnded
  await inTool;
  inTool := FALSE;
  if FIXED /\ steerQ /= <<>> then steerQ := steerQ \o held;
  else seen := seen \o held;
  end if;
  held := <<>>;
```

```p
// P, one branch of the tick handler
} else if (pick == 3) {
  s.inTool = false;
  if (fixed && sizeof(s.steerQ) > 0) {
    s.steerQ = Concat(s.steerQ, s.held);
  } else {
    s.seen = Concat(s.seen, s.held);
  }
  s.held = default(seq[int]);
}
```

```ts
// TypeScript, conformance/inbox.ts
case "waitEnded":
  s.inTool = false;
  if (s.steerQ.length > 0) s.steerQ.push(...s.held);
  else s.seen.push(...s.held);
  s.held = [];
```

To a TypeScript engineer P and PlusCal read most like code: assignment, `if`, no frame conditions.
Quint reads like typed TypeScript with records and lists, but every action states every variable's next
value (`x' = x`), which is the price of its being a plain TLA+ action underneath. Raw TLA+ (the
`pcal.trans` output, and what `quint compile` emits) is the least familiar of the four.

## What each checker guarantees

| Checker                   | Kind                                            | What a pass means                                                                |
| ------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `quint run`               | random simulation                               | no violation in N sampled traces of up to k steps                                |
| `quint verify` (Apalache) | symbolic, bounded                               | no violation on any path of up to k steps                                        |
| TLC                       | explicit-state, exhaustive                      | no violation in any reachable state, when the state space is finite (it is here) |
| `p check`                 | systematic schedule testing (random by default) | no violation in N sampled schedules of up to k steps                             |

Quint run and P sample; Apalache and TLC are exhaustive, Apalache to a depth and TLC over everything.
TLC also reports the depth of the whole state graph, which tells you whether a bounded check covered it.

## Results

Measured on `ubuntu-latest` (4 cores) by the workflow: the small model in [run 46220839722](https://github.com/introspection-org/recipes/actions/runs/46220839722), the full runtime in [run 46222923292](https://github.com/introspection-org/recipes/actions/runs/46222923292). Wall time includes each tool's start-up
(Node for Quint, the JVM for TLC and Apalache, .NET for P). Quint run and P sample 10,000 traces or
schedules, with a step bound of 5 per message for Quint and 20 per message for P's scheduling steps;
TLC explores everything.

| Tool                | Variant                    | Result                                                      | Time                             | Peak memory   | Explored                                                  | Counterexample length |
| ------------------- | -------------------------- | ----------------------------------------------------------- | -------------------------------- | ------------- | --------------------------------------------------------- | --------------------- |
| quint run           | today, 3 messages          | violation                                                   | 1.6 s                            | 152 MB        | found in about 11 traces                                  | 8 states              |
| quint run           | fixed, 2 / 3 / 4 / 6 / 8   | pass                                                        | 2.1 / 2.2 / 2.2 / 2.5 / 3.0 s    | 130 MB        | 10,000 traces each                                        |                       |
| quint verify        | today, 3 messages          | violation                                                   | 10.6 s                           | 408 MB        | every path to 15 steps                                    | 8 states              |
| quint verify        | fixed, 2 / 3 / 4 / 6 / 8   | pass at 2 (29.1 s); timed out at 3, 4, 6 and 8 (10 min cap) |                                  | 425 to 710 MB | every path to 10 steps at 2                               |                       |
| TLC                 | today, 3 messages          | violation                                                   | 2.1 s                            | 112 MB        | 28 states, depth 8                                        | 8 states              |
| TLC                 | fixed, 2 / 3 / 4 / 6 / 8   | pass                                                        | 0.7 to 0.9 s each                | 106 to 112 MB | 13 / 26 / 45 / 105 / 201 states, depth 5 / 6 / 7 / 9 / 11 |                       |
| TLC on Quint's TLA+ | today, and fixed at 2 to 8 | same as TLC                                                 | 0.7 to 1.1 s each                | 109 to 115 MB | the same counts and depths                                | 8 states              |
| p check             | today, 3 messages          | violation                                                   | 0.5 s                            | 70 MB         | 3 schedules                                               | 10 states             |
| p check             | fixed, 2 / 3 / 4 / 6 / 8   | pass                                                        | 7.7 / 9.3 / 11.3 / 18.8 / 28.5 s | 152 to 157 MB | 10,000 schedules each                                     |                       |

TLC's whole state space is 201 states at 8 messages, so it finishes in its JVM start-up time at every
size. Apalache could not prove `fixed` at 3 messages to 15 steps in 10 minutes, a property TLC settles
over all 26 reachable states in 0.7 s: it encodes every path up to the bound as one SMT problem, and the
sequences in this model are expensive for it. P's time grows with the schedule count times the schedule length. P reports exploring only 1 or 2
distinct "timelines" in 10,000 fixed schedules, its own measure of distinct interleavings, which says its
random scheduler rarely varies the order of the two machines' events here.

## Traces and conformance with the TypeScript

The user's criterion is how tightly a spec ties to the TypeScript, so each checker's traces were
replayed against a minimal TypeScript inbox (`conformance/inbox.ts`, the `fixed` design, not `src/`).

| Tool         | Machine-readable traces (pinned version)                                                    | Spec trace replayed against TS          | TS trace checked against spec                                                                    |
| ------------ | ------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Quint 0.35.0 | ITF JSON, `--out-itf`, for a violation and for sampled traces (`--n-traces`)                | yes: 16 lines of loader                 | yes: generated `run` with `.expect` per step, `quint test` (5 lines of generator)                |
| TLC 1.7.4    | text only: `-dumpTrace json` is not in 1.7.4 (it is in the 1.8.0 pre-release)               | yes: 24 lines parsing `State n:` blocks | yes: a generated trace module, `TraceNext == Next /\ vars' = Trace[i+1]` (15 lines of generator) |
| P 3.1.0      | JSON per bug (`*.trace.json`), with announced payloads as JSON; none for a passing schedule | yes: 7 lines of loader                  | not attempted: P has no log-checking mode; PObserve is a separate tool                           |

`replay.ts` (32 lines) is shared: from each state it tries the TypeScript inbox's enabled actions and
requires one to land exactly in the trace's next state. Each tool's `fixed` witness (a run with an
invariant that fails once every message is read) replays; each `today` counterexample fails to replay at
the wait, which is the bug. A trace needs to contain the full state for this, which is free in Quint and
TLC and in P means announcing the state after every step.

## Quint as the only spec people edit

`quint compile --target tlaplus` (Quint 0.35.0, through Apalache) emits TLA+ that TLC checks with three
additions: Apalache's own `Apalache.tla` and `Variants.tla` modules, extracted from its jar, and a
config naming `q_init`, `q_step` and `q_inv`. On the small model it gives the same state counts and
depths as the hand-written PlusCal, so the PlusCal here is a measuring fixture, not something to keep.

### The full runtime: does exhaustive checking find more than sampling?

`full/` is #607's `pi.qnt`, `inbox.qnt` and `runtime.qnt` at 9d6da516 (two agents, four messages,
invariant `safe`), unchanged.

| Check                                                     | Result                                              | Time    | Peak memory | Explored                                               |
| --------------------------------------------------------- | --------------------------------------------------- | ------- | ----------- | ------------------------------------------------------ |
| `quint run`, 50,000 traces of 30 steps                    | pass                                                | 12.8 s  | 196 MB      | 50,000 sampled traces                                  |
| `quint verify` (Apalache), 8 steps                        | timed out (20 min cap), so 12 and 16 were not tried | 1,200 s | 2.3 GB      | nothing reported                                       |
| TLC on `quint compile --target tlaplus` output, 4 workers | pass, exhaustive                                    | 14.3 s  | 4.3 GB      | 4,218,053 states generated, 487,469 distinct, depth 23 |

**No exhaustive run found a violation that `quint run`'s 50,000 sampled traces missed.** TLC checked
every reachable state of the full runtime in 14 seconds, and the state graph is 23 steps deep, so
`quint verify` at #607's 12 steps could not cover it even if it finished; here it did not finish 8
steps in 20 minutes, on this copy or on an earlier one (whose TLC run took 4 s: 134,881 states,
depth 13). #607's own `verify` job, at 12 steps with a 20-minute timeout, had not completed a run when
this was measured.

Two things broke on the way, both in Quint's exhaustive path rather than its simulator:

- Quint 0.35.0 cannot flatten an instance of a module that imports another qualified
  (`import inbox as ix`): `quint verify` and `quint compile` stop with `QNT404 Name
'agents::runtime::ix::init' not found`, while `quint run` handles it. #607 has since switched to
  unqualified imports, which flatten.
- The TLA+ that `quint compile` writes extends Apalache's `Apalache` and `Variants` modules and names
  its operators `q_init`, `q_step` and `q_inv`; TLC needs those two modules copied from Apalache's jar
  and a three-line config. With them it works unchanged on both the small model and the full runtime.

## Install and CI cost

| Tool         | Setup on a fresh runner                                            | Check, small model    | Exhaustive on the full runtime        |
| ------------ | ------------------------------------------------------------------ | --------------------- | ------------------------------------- |
| Quint run    | Node, then `npx` fetches Quint: 15 s with Java and Apalache below  | 1.6 to 3.0 s          | sampled only: 50,000 traces in 12.8 s |
| Quint verify | as above, Java 21 and the Apalache download                        | 10.6 s to over 10 min | timed out at 8 steps (20 min)         |
| TLC          | Java 21 and one 2.2 MB jar: under 1 s with the runner's cached JDK | 0.7 to 2 s            | 14 s via Quint's export               |
| P            | .NET 8 and `dotnet tool install P`: 8 to 12 s, then 7 s to compile | 0.5 to 28.5 s         | not ported                            |

TLC on Quint's export needs Quint, Apalache (to compile) and Java; the hand-written PlusCal needs only
Java. Job minutes in the run that measured the small model: quint 41.3 (four 10-minute Apalache timeouts),
full 20.7 (one 20-minute Apalache timeout), P 1.8, TLC 0.9 (including Quint's export of all six models
and the full runtime), conformance 0.3.

## Recommendation

Keep Quint as the only spec people edit, and add TLC on `quint compile --target tlaplus` output as its
exhaustive check in CI. On cost, Quint is the fastest sampler (`quint run`: 2 to 3 s for 10,000 traces,
where P takes 8 to 28 s for 10,000 schedules) and TLC the fastest exhaustive checker: it covered the full
runtime's 487,469 states in 14 seconds, where Apalache did not finish 8 steps in 20 minutes, and on the
small model Apalache timed out at 3 messages on a 26-state space. Nothing exhaustive found what the
50,000 sampled traces had missed. Keep `quint run` for fast feedback and its ITF traces for model-based
tests against the TypeScript: ITF was the cheapest format to replay, and Quint the only tool where checking
a recorded TypeScript trace against the spec needed no new spec file. P is not worth adopting: three
times the code for the same model, sampling only, no way to check a recorded log, and a .NET toolchain.
The hand-written PlusCal is a measuring fixture, not something to keep.
