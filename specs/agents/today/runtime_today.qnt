// Today's agent messaging over Pi, root and one child, to find what the current code allows.
module runtime_today {
  import pi.* from "../pi"
  import inbox_today.* from "./inbox_today"

  const MESSAGES: int
  // Close only once the delivery chain is empty: shuts one window, to find the others.
  const CLOSE_AFTER_CHAIN: bool
  pure val AGENTS = Set("root", "child")

  var ib: str -> Inbox
  var sess: str -> Session
  var seen: str -> List[Msg]
  var accepted: str -> List[Msg]
  var dropped: str -> List[Msg]
  // Whether the run takes messages (`accepting()`); root always does.
  var running: str -> bool
  // A child's delegated-runs loop between its turns.
  var between: bool
  var nextId: int
  // The child finished on its own (its loop found nothing to do), not closed by its parent.
  var finished: bool

  action init = all {
    ib' = AGENTS.mapBy(_ => fresh),
    sess' = AGENTS.mapBy(_ => idle),
    seen' = AGENTS.mapBy(_ => List()),
    accepted' = AGENTS.mapBy(_ => List()),
    dropped' = AGENTS.mapBy(_ => List()),
    running' = AGENTS.mapBy(_ => true),
    between' = false,
    nextId' = 0,
    finished' = false,
  }

  // Root is busy until its session settles and isIdle() holds.
  pure def busy(a: str, s: Session): bool = a == "child" or s.streaming or s.settling

  // Hand messages to a's session as today: a child's runner queues them; root's sendMessage
  // queues while streaming (A7) and otherwise starts a turn with them.
  pure def hand(a: str, s: Session, ms: List[Msg]): Read =
    if (ms.length() == 0) { session: s, read: List() }
    else if (a == "child" or s.streaming)
      { session: ms.foldl(s, (acc, m) => if (m.kind == Steer) steer(acc, List(m)) else followUp(acc, List(m))), read: List() }
    else runStart(s, ms)

  action keep = all { accepted' = accepted, dropped' = dropped, running' = running, between' = between, nextId' = nextId, finished' = finished }

  action upd(a: str, i: Inbox, s: Session, r: List[Msg]): bool = all {
    ib' = ib.set(a, i), sess' = sess.set(a, s), seen' = seen.set(a, seen.get(a).concat(r)),
  }

  action send(a: str, k: Kind): bool = all {
    nextId < MESSAGES,
    running.get(a),
    val m = { id: nextId, kind: k }
    all {
      ib' = ib.set(a, { ...ib.get(a), chain: ib.get(a).chain.append(Deliver(m)) }),
      accepted' = accepted.set(a, accepted.get(a).append(m)),
      nextId' = nextId + 1,
      sess' = sess, seen' = seen, dropped' = dropped, running' = running, between' = between, finished' = finished,
    },
  }

  // The promise chain runs its next operation.
  action chainStep(a: str): bool = all {
    ib.get(a).chain.length() > 0,
    val i = ib.get(a)
    val d = match i.chain[0] {
      | Deliver(m) => deliverNow({ ...i, chain: i.chain.slice(1, i.chain.length()) }, m, busy(a, sess.get(a)))
      | Flush => flush({ ...i, chain: i.chain.slice(1, i.chain.length()) })
    }
    val r = hand(a, sess.get(a), d.hand)
    all { upd(a, d.inbox, r.session, r.read), keep },
  }

  action sessionUp(a: str): bool = all {
    ib.get(a).starting, running.get(a),
    val r = runStart(sess.get(a), ib.get(a).held)
    all { upd(a, { ...ib.get(a), starting: false, held: List() }, r.session, r.read), keep },
  }

  action piModelStep(a: str): bool = all {
    val s = sess.get(a)
    all { s.streaming, not(s.inTool), not(s.ending),
      val r = modelStep(s)
      all { upd(a, ib.get(a), r.session, r.read), keep } },
  }

  action piWouldStop(a: str): bool = all {
    val s = sess.get(a)
    all { s.streaming, not(s.inTool), not(s.ending), s.steerQ.length() == 0,
      val r = wouldStop(s)
      all { upd(a, ib.get(a), r.session, r.read), keep } },
  }

  action piEndCheck(a: str): bool = all {
    sess.get(a).ending,
    upd(a, ib.get(a), endCheck(sess.get(a)), List()), keep,
  }

  // The session settles; for the child, its prompt resolves and its delegated loop takes over.
  action runEnds(a: str): bool = all {
    sess.get(a).settling,
    ib' = ib, seen' = seen, accepted' = accepted, dropped' = dropped, running' = running, nextId' = nextId,
    sess' = sess.set(a, runEnded(sess.get(a))),
    between' = if (a == "child") true else between,
    finished' = finished,
  }

  // Root's idle-gated delivery flushes what is held.
  action rootFlush = all {
    not(sess.get("root").streaming), ib.get("root").held.length() > 0,
    upd("root", { ...ib.get("root"), chain: ib.get("root").chain.append(Flush) }, sess.get("root"), List()), keep,
  }

  // An `agent` wait in a tool call (root, or a child mid-turn), or a child's loop waiting on its runs.
  action waitStarts(a: str): bool = all {
    not(ib.get(a).waiting), not(ib.get(a).finalizing),
    val s = sess.get(a)
    val inTurn = s.streaming and not(s.inTool) and not(s.ending)
    all { inTurn or (a == "child" and between and running.get(a)),
      upd(a, { ...ib.get(a), waiting: true, resolved: false, got: List() }, { ...s, inTool: inTurn }, List()), keep },
  }

  // The message branch wins: its messages are the wait's result (a child's loop prompts with them).
  action waitReports(a: str): bool = all {
    ib.get(a).waiting, ib.get(a).resolved,
    val i = { ...ib.get(a), waiting: false, resolved: false, got: List() }
    val s = sess.get(a)
    if (s.inTool) all { upd(a, i, { ...s, inTool: false }, ib.get(a).got), keep }
    else {
      val r = runStart(s, ib.get(a).got)
      all { upd(a, i, r.session, r.read), accepted' = accepted, dropped' = dropped, running' = running, nextId' = nextId, between' = false, finished' = finished }
    },
  }

  // What it waited on settles first: listening aborts, and what the waiter got is late.
  action waitSettles(a: str): bool = all {
    ib.get(a).waiting,
    upd(a, { ...ib.get(a), waiting: false, resolved: false, got: List(), finalizing: true, late: ib.get(a).got }, sess.get(a), List()), keep,
  }

  // After `await message`: restore what was late, then a tool wait returns everything held.
  action waitFinally(a: str): bool = all {
    ib.get(a).finalizing,
    val restored = ib.get(a).late.concat(ib.get(a).held)
    val s = sess.get(a)
    if (s.inTool) all { upd(a, { ...ib.get(a), finalizing: false, late: List(), held: List() }, { ...s, inTool: false }, restored), keep }
    else all { upd(a, { ...ib.get(a), finalizing: false, late: List(), held: restored }, s, List()), keep },
  }

  // The child's loop with nothing to wait on: a prompt for what is held, or it finishes.
  action loopNext: bool = all {
    between, running.get("child"), not(ib.get("child").waiting), not(ib.get("child").finalizing),
    not(CLOSE_AFTER_CHAIN) or ib.get("child").chain.length() == 0,
    val i = ib.get("child")
    if (i.held.length() > 0) {
      val r = runStart(sess.get("child"), i.held)
      all { upd("child", { ...i, held: List() }, r.session, r.read), accepted' = accepted, dropped' = dropped, running' = running, nextId' = nextId, between' = false, finished' = finished }
    } else all {
      ib' = ib, sess' = sess, seen' = seen, accepted' = accepted, dropped' = dropped, nextId' = nextId,
      running' = running.set("child", false), between' = false, finished' = true,
    },
  }

  // The parent closes or interrupts the child: its run ends, what is held is dropped.
  action closeChild = all {
    running.get("child"),
    not(CLOSE_AFTER_CHAIN) or ib.get("child").chain.length() == 0,
    ib' = ib.set("child", { ...ib.get("child"), held: List(), waiting: false, resolved: false, got: List() }),
    dropped' = dropped.set("child", dropped.get("child").concat(ib.get("child").held).concat(ib.get("child").got)),
    sess' = sess.set("child", { ...runEnded(sess.get("child")), inTool: false }),
    running' = running.set("child", false),
    seen' = seen, accepted' = accepted, nextId' = nextId, between' = false, finished' = finished,
  }

  action step = {
    nondet a = AGENTS.oneOf()
    nondet k = Set(Steer, FollowUp).oneOf()
    any { send(a, k), chainStep(a), sessionUp(a), piModelStep(a), piWouldStop(a), piEndCheck(a), runEnds(a), rootFlush,
      waitStarts(a), waitReports(a), waitSettles(a), waitFinally(a), loopNext, closeChild }
  }

  pure def count(l: List[Msg], id: int): int = l.foldl(0, (n, m) => if (m.id == id) n + 1 else n)
  pure def inChain(l: List[Op], id: int): int = l.foldl(0, (n, o) => match o { | Deliver(m) => if (m.id == id) n + 1 else n | Flush => n })

  val inOrder = AGENTS.forall(a => seen.get(a).indices().forall(i => i == 0 or seen.get(a)[i - 1].id < seen.get(a)[i].id))

  val exactlyOnce = AGENTS.forall(a => accepted.get(a).foldl(true, (ok, m) => {
    val i = ib.get(a)
    ok and count(seen.get(a), m.id) + count(i.held, m.id) + count(i.got, m.id) + count(i.late, m.id)
      + inChain(i.chain, m.id) + count(sess.get(a).steerQ, m.id) + count(sess.get(a).followQ, m.id)
      + count(dropped.get(a), m.id) == 1 }))

  // A finished child reads nothing more; root reads its queue only when a turn starts, which nothing requests.
  val nothingStranded = AGENTS.forall(a => {
    val s = sess.get(a)
    val queued = s.steerQ.length() + s.followQ.length() > 0
    not(queued and not(s.streaming) and (not(running.get(a)) or (a == "root" and ib.get(a).held.length() == 0 and ib.get(a).chain.length() == 0)))
  })

  // A child that finishes on its own leaves nothing unread in its session.
  val nothingStrandedAtFinish = not(finished and sess.get("child").steerQ.length() + sess.get("child").followQ.length() > 0)

  // Root has nothing queued in its session while no run is going and nothing would start one.
  val rootNothingStranded = {
    val s = sess.get("root")
    not(not(s.streaming) and s.steerQ.length() + s.followQ.length() > 0 and ib.get("root").held.length() == 0 and ib.get("root").chain.length() == 0)
  }

  // Nothing is handed to a run that has finished or was closed.
  val nothingToAClosedRun = AGENTS.forall(a => running.get(a) or ib.get(a).chain.length() == 0)
}

module today {
  import runtime_today(MESSAGES = 4, CLOSE_AFTER_CHAIN = false).*
}

module todayClosingAfterChain {
  import runtime_today(MESSAGES = 4, CLOSE_AFTER_CHAIN = true).*
}
