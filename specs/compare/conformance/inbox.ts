// A minimal TypeScript root inbox over a stand-in for Pi's session, the `fixed` design.
// Conformance tests replay each checker's traces against it; record.ts walks it at random
// to check its traces against the specs.

export interface State {
  streaming: boolean;
  inTool: boolean;
  steerQ: number[];
  held: number[];
  seen: number[];
  nextId: number;
}

export const ACTIONS = [
  "send",
  "turnStarted",
  "modelStep",
  "waitStarted",
  "waitEnded",
  "runEnded",
] as const;
export type Action = (typeof ACTIONS)[number];

export class RootInbox {
  state: State = {
    streaming: false,
    inTool: false,
    steerQ: [],
    held: [],
    seen: [],
    nextId: 0,
  };

  readonly messages: number;

  constructor(messages: number) {
    this.messages = messages;
  }

  enabled(action: Action): boolean {
    const s = this.state;
    switch (action) {
      case "send":
        return s.nextId < this.messages;
      case "turnStarted":
        return !s.streaming && s.held.length > 0;
      case "modelStep":
        return s.streaming && !s.inTool && s.steerQ.length > 0;
      case "waitStarted":
        return s.streaming && !s.inTool;
      case "waitEnded":
        return s.inTool;
      case "runEnded":
        return s.streaming && !s.inTool && s.steerQ.length === 0;
    }
  }

  apply(action: Action): void {
    const s = this.state;
    switch (action) {
      case "send":
        if (s.streaming && !s.inTool) s.steerQ.push(s.nextId);
        else s.held.push(s.nextId);
        s.nextId += 1;
        return;
      case "turnStarted":
        s.seen.push(...s.held, ...s.steerQ);
        s.held = [];
        s.steerQ = [];
        s.streaming = true;
        s.inTool = false;
        return;
      case "modelStep":
        s.seen.push(...s.steerQ);
        s.steerQ = [];
        return;
      case "waitStarted":
        s.inTool = true;
        return;
      case "waitEnded":
        s.inTool = false;
        if (s.steerQ.length > 0) s.steerQ.push(...s.held);
        else s.seen.push(...s.held);
        s.held = [];
        return;
      case "runEnded":
        s.streaming = false;
        return;
    }
  }

  clone(): RootInbox {
    const c = new RootInbox(this.messages);
    c.state = structuredClone(this.state);
    return c;
  }
}

export function sameState(a: State, b: State): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function normalize(s: State): State {
  return {
    streaming: s.streaming,
    inTool: s.inTool,
    steerQ: s.steerQ,
    held: s.held,
    seen: s.seen,
    nextId: s.nextId,
  };
}
