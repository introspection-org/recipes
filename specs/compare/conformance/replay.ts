// Replay a trace against the TypeScript inbox: each step must be one action it can take
// that lands in exactly the trace's next state.
import {
  ACTIONS,
  type Action,
  RootInbox,
  sameState,
  type State,
} from "./inbox.ts";

export function replay(states: State[], messages: number): Action[] {
  let impl = new RootInbox(messages);
  if (!sameState(impl.state, states[0]))
    throw new Error(`initial state differs: ${JSON.stringify(states[0])}`);
  const taken: Action[] = [];
  for (let i = 1; i < states.length; i++) {
    if (sameState(states[i - 1], states[i])) continue;
    const next = ACTIONS.map((a) => {
      if (!impl.enabled(a)) return undefined;
      const c = impl.clone();
      c.apply(a);
      return sameState(c.state, states[i]) ? { a, c } : undefined;
    }).find(Boolean);
    if (!next)
      throw new Error(
        `step ${i}: no action reaches ${JSON.stringify(states[i])} from ${JSON.stringify(impl.state)}`,
      );
    taken.push(next.a);
    impl = next.c;
  }
  return taken;
}
