// Root's inbox over Pi's session, cut to what "a wait reports a newer message ahead of an
// unread steer" needs (#607's counterexample 3). Every message is a steer. FIXED switches
// waitEnded from today's behaviour to inbox.qnt's: a wait whose session still has an unread
// steer queues what it holds behind it.
module root {
  const N: int
  const FIXED: bool

  // Pi: a run is going, it is inside a tool call (root's `agent` wait), and its steering queue.
  // Root's inbox is Idle, Busy or Waiting exactly as the run is idle, streaming, or in the wait.
  var streaming: bool
  var inTool: bool
  var steerQ: List[int]
  // What root's inbox holds: before a turn, or while a wait listens.
  var held: List[int]
  // What the model read, in order.
  var seen: List[int]
  var nextId: int

  action init = all {
    streaming' = false, inTool' = false, steerQ' = List(), held' = List(), seen' = List(), nextId' = 0,
  }

  // A message reaches root: while a run streams outside the wait it is steered into Pi (A1, A7);
  // otherwise root holds it, for the next turn or as the wait's result.
  action send = all {
    nextId < N,
    if (streaming and not(inTool)) all { steerQ' = steerQ.append(nextId), held' = held }
    else all { steerQ' = steerQ, held' = held.append(nextId) },
    nextId' = nextId + 1, streaming' = streaming, inTool' = inTool, seen' = seen,
  }

  // A turn opens with what root holds; Pi polls its steering queue after the prompt (A2).
  action turnStarted = all {
    not(streaming), held.length() > 0,
    seen' = seen.concat(held).concat(steerQ),
    streaming' = true, inTool' = false, steerQ' = List(), held' = List(), nextId' = nextId,
  }

  // Steers are read between model calls, never inside a tool call (A3).
  action modelStep = all {
    streaming, not(inTool), steerQ.length() > 0,
    seen' = seen.concat(steerQ), steerQ' = List(),
    streaming' = streaming, inTool' = inTool, held' = held, nextId' = nextId,
  }

  // The model calls `agent` wait. A steer queued while it produced the call stays unread (A3).
  action waitStarted = all {
    streaming, not(inTool),
    inTool' = true,
    streaming' = streaming, steerQ' = steerQ, held' = held, seen' = seen, nextId' = nextId,
  }

  // The wait ends with what root holds as its result. Today the model reads it at once;
  // fixed, if Pi still has an unread steer, it is steered in behind it.
  action waitEnded = all {
    inTool,
    inTool' = false, held' = List(),
    if (FIXED and steerQ.length() > 0) all { steerQ' = steerQ.concat(held), seen' = seen }
    else all { steerQ' = steerQ, seen' = seen.concat(held) },
    streaming' = streaming, nextId' = nextId,
  }

  // With nothing queued the run ends and root is idle (A4, A5).
  action runEnded = all {
    streaming, not(inTool), steerQ.length() == 0,
    streaming' = false,
    inTool' = inTool, steerQ' = steerQ, held' = held, seen' = seen, nextId' = nextId,
  }

  action step = any { send, turnStarted, modelStep, waitStarted, waitEnded, runEnded }

  val inOrder = seen.indices().forall(i => i == 0 or seen[i - 1] < seen[i])

  // Violated once every message is read: a witness trace for conformance replay.
  val notAllRead = seen.length() < N
}
