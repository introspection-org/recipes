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

| Tool | Files | Lines (code, without comments) |
| --- | --- | --- |
| Quint | `quint/root.qnt`, `today.qnt`, `fixed.qnt` | 49 |
| TLA+ (PlusCal) | `tla/Root.tla`, one `.cfg` per run | 47 of PlusCal, plus 47 of the translation `pcal.trans` writes into the same file |
| P | `p/PSrc/Root.p`, `PSpec/InOrder.p`, `PTst/Tests.p` | 139 |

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

| Checker | Kind | What a pass means |
| --- | --- | --- |
| `quint run` | random simulation | no violation in N sampled traces of up to k steps |
| `quint verify` (Apalache) | symbolic, bounded | no violation on any path of up to k steps |
| TLC | explicit-state, exhaustive | no violation in any reachable state, when the state space is finite (it is here) |
| `p check` | systematic schedule testing (random by default) | no violation in N sampled schedules of up to k steps |

Quint run and P sample; Apalache and TLC are exhaustive, Apalache to a depth and TLC over everything.
TLC also reports the depth of the whole state graph, which tells you whether a bounded check covered it.

## Results

RESULTS_PLACEHOLDER

## Traces and conformance with the TypeScript

The user's criterion is how tightly a spec ties to the TypeScript, so each checker's traces were
replayed against a minimal TypeScript inbox (`conformance/inbox.ts`, the `fixed` design, not `src/`).

| Tool | Machine-readable traces (pinned version) | Spec trace replayed against TS | TS trace checked against spec |
| --- | --- | --- | --- |
| Quint 0.35.0 | ITF JSON, `--out-itf`, for a violation and for sampled traces (`--n-traces`) | yes: 16 lines of loader | yes: generated `run` with `.expect` per step, `quint test` (5 lines of generator) |
| TLC 1.7.4 | text only: `-dumpTrace json` is not in 1.7.4 (it is in the 1.8.0 pre-release) | yes: 24 lines parsing `State n:` blocks | yes: a generated trace module, `TraceNext == Next /\ vars' = Trace[i+1]` (15 lines of generator) |
| P 3.1.0 | JSON per bug (`*.trace.json`), with announced payloads as JSON; none for a passing schedule | yes: 7 lines of loader | not attempted: P has no log-checking mode; PObserve is a separate tool |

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

FULL_PLACEHOLDER

## Install and CI cost

COST_PLACEHOLDER

## Recommendation

RECOMMENDATION_PLACEHOLDER
