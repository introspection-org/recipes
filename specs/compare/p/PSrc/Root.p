// Root's inbox over Pi's session, cut to what "a wait reports a newer message ahead of an
// unread steer" needs. Every message is a steer. `fixed` switches waitEnded from today's
// behaviour to inbox.qnt's. Another machine sends the messages; Pi's steps are self-sent ticks.
type tState = (streaming: bool, inTool: bool, steerQ: seq[int], held: seq[int], seen: seq[int], nextId: int);

event eMsg: int;
event eTick;
event eNext;
event eState: tState;
event eSpecInit: int;

machine Root {
  var n: int;
  var fixed: bool;
  var ticking: bool;
  var s: tState;

  start state Run {
    entry (cfg: (n: int, fixed: bool)) {
      n = cfg.n;
      fixed = cfg.fixed;
      announce eState, s;
    }

    // While a run streams outside the wait the message is steered into Pi (A1, A7);
    // otherwise root holds it, for the next turn or as the wait's result.
    on eMsg do (id: int) {
      if (s.streaming && !s.inTool) {
        s.steerQ += (sizeof(s.steerQ), id);
      } else {
        s.held += (sizeof(s.held), id);
      }
      s.nextId = id + 1;
      announce eState, s;
      Tick();
    }

    on eTick do {
      var options: seq[int];
      var pick: int;
      ticking = false;
      // 0 turnStarted, 1 modelStep, 2 waitStarted, 3 waitEnded, 4 runEnded, 5 yield
      if (!s.streaming && sizeof(s.held) > 0) { options += (sizeof(options), 0); }
      if (s.streaming && !s.inTool && sizeof(s.steerQ) > 0) { options += (sizeof(options), 1); }
      if (s.streaming && !s.inTool) { options += (sizeof(options), 2); }
      if (s.inTool) { options += (sizeof(options), 3); }
      if (s.streaming && !s.inTool && sizeof(s.steerQ) == 0) { options += (sizeof(options), 4); }
      if (sizeof(options) == 0) { return; }
      // A machine's queue is FIFO, so a message lands between two steps only if root may
      // also yield while messages are still to come.
      if (s.nextId < n) { options += (sizeof(options), 5); }
      pick = options[choose(sizeof(options))];
      if (pick == 0) {
        // A turn opens with what root holds; Pi polls its steering queue after the prompt (A2).
        s.seen = Concat(Concat(s.seen, s.held), s.steerQ);
        s.streaming = true;
        s.inTool = false;
        s.steerQ = default(seq[int]);
        s.held = default(seq[int]);
      } else if (pick == 1) {
        // Steers are read between model calls, never inside a tool call (A3).
        s.seen = Concat(s.seen, s.steerQ);
        s.steerQ = default(seq[int]);
      } else if (pick == 2) {
        // The model calls `agent` wait; a steer queued while it produced the call stays unread.
        s.inTool = true;
      } else if (pick == 3) {
        // The wait ends with what root holds. Today the model reads it at once; fixed, if Pi
        // still has an unread steer, it is steered in behind it.
        s.inTool = false;
        if (fixed && sizeof(s.steerQ) > 0) {
          s.steerQ = Concat(s.steerQ, s.held);
        } else {
          s.seen = Concat(s.seen, s.held);
        }
        s.held = default(seq[int]);
      } else if (pick == 4) {
        // With nothing queued the run ends and root is idle (A4, A5).
        s.streaming = false;
      }
      if (pick != 5) { announce eState, s; }
      Tick();
    }
  }

  fun Tick() {
    if (!ticking) {
      ticking = true;
      send this, eTick;
    }
  }
}

machine Sender {
  var root: Root;
  var n: int;
  var i: int;

  start state Run {
    entry (cfg: (root: Root, n: int)) {
      root = cfg.root;
      n = cfg.n;
      send this, eNext;
    }

    on eNext do {
      if (i < n) {
        send root, eMsg, i;
        i = i + 1;
        send this, eNext;
      }
    }
  }
}

fun Concat(a: seq[int], b: seq[int]): seq[int] {
  var i: int;
  while (i < sizeof(b)) {
    a += (sizeof(a), b[i]);
    i = i + 1;
  }
  return a;
}
