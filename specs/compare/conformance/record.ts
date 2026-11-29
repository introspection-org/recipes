// The other direction: walk inbox.ts at random, record its states, and write a Quint run
// and a TLA+ trace module that check the recorded behaviour is one the spec allows.
// Usage: node record.ts <outDir> <seed>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ACTIONS, type Action, RootInbox, type State } from "./inbox.ts";

const [outDir, seedArg] = process.argv.slice(2);
let seed = Number(seedArg ?? 1);
const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;

const impl = new RootInbox(3);
const states: State[] = [structuredClone(impl.state)];
const actions: Action[] = [];
for (let i = 0; i < 15; i++) {
  const enabled = ACTIONS.filter((a) => impl.enabled(a));
  if (enabled.length === 0) break;
  const a = enabled[Math.floor(rand() * enabled.length)];
  impl.apply(a);
  actions.push(a);
  states.push(structuredClone(impl.state));
}

mkdirSync(outDir, { recursive: true });
const qList = (l: number[]) => `List(${l.join(", ")})`;
const qState = (s: State) =>
  `all { streaming == ${s.streaming}, inTool == ${s.inTool}, steerQ == ${qList(s.steerQ)}, held == ${qList(s.held)}, seen == ${qList(s.seen)}, nextId == ${s.nextId} }`;
writeFileSync(
  join(outDir, "recorded.qnt"),
  `module recorded {\n  import root(N = 3, FIXED = true).* from "./root"\n\n  run recordedTest = init.expect(${qState(states[0])})\n${actions
    .map((a, i) => `    .then(${a}).expect(${qState(states[i + 1])})`)
    .join("\n")}\n}\n`,
);

const tSeq = (l: number[]) => `<<${l.join(", ")}>>`;
const tState = (s: State) =>
  `[streaming |-> ${s.streaming ? "TRUE" : "FALSE"}, inTool |-> ${s.inTool ? "TRUE" : "FALSE"}, steerQ |-> ${tSeq(s.steerQ)}, held |-> ${tSeq(s.held)}, seen |-> ${tSeq(s.seen)}, nextId |-> ${s.nextId}]`;
writeFileSync(
  join(outDir, "Recorded.tla"),
  `---- MODULE Recorded ----
EXTENDS Root
VARIABLE i
Trace == <<${states.map(tState).join(",\n  ")}>>
Matches(k) == streaming = Trace[k].streaming /\\ inTool = Trace[k].inTool /\\ steerQ = Trace[k].steerQ
  /\\ held = Trace[k].held /\\ seen = Trace[k].seen /\\ nextId = Trace[k].nextId
TraceInit == Init /\\ i = 1 /\\ Matches(1)
\\* k is bound, so priming Matches(k) primes the variables but not the index.
TraceNext == i < Len(Trace) /\\ Next /\\ i' = i + 1 /\\ \\E k \\in {i + 1} : Matches(k)'
\\* Violated once the whole recording is matched step by step.
NotMatched == i < Len(Trace)
====
`,
);
writeFileSync(
  join(outDir, "Recorded.cfg"),
  "CONSTANTS\n  N = 3\n  FIXED = TRUE\nINIT TraceInit\nNEXT TraceNext\nINVARIANT NotMatched\n",
);
writeFileSync(
  join(outDir, "recorded.json"),
  JSON.stringify({ actions, states }, null, 2),
);
console.log(`${actions.length} steps: ${actions.join(" ")}`);
