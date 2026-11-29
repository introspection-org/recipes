// The agent runtime as Recipes drives it, composed over Pi's session (specs/agents/pi.qnt).
// Today it composes the inbox for N agents; the run lifecycle, session slots, waits,
// completion delivery and batches plug in here (their models of today's code are in today/).
//
// Pi assumptions, read against @earendil-works/pi-coding-agent and pi-agent-core 1.5.2
// and pinned by test/pi-session-assumptions.test.ts against a real session:
//   A1 steer/followUp queue on the session whether or not a run is going; nothing drops them.
//   A2 a run starts with its prompt, then polls the steering queue.
//   A3 steers are read between model calls, after the current tool call ends.
//   A4 a run that would stop reads its follow-ups and goes on; with none it emits agent_end.
//   A5 isStreaming (so !isIdle) stays true through agent_end's listeners; anything queued by
//      then gets a fresh run (AgentSession), and only what is queued after that last check
//      waits for the next prompt.
//   A6 clearQueue empties both queues, returning the steers and follow-ups session.steer/followUp queued.
//   A7 sendMessage with triggerTurn starts a turn on an idle session, and queues per
//      deliverAs while one streams.
//   A8 an extension message steered into a streaming session is announced by message_end as it
//      is read, which is how root's inbox knows what Pi has read (root has no clearQueue).
module runtime {
  import pi.* from "./pi"
  import inbox.* from "./inbox"

  const AGENTS: Set[str]
  const MESSAGES: int

  var ib: str -> Inbox
  var sess: str -> Session
  var seen: str -> List[Msg]
  var accepted: str -> List[Msg]
  var dropped: str -> List[Msg]
  var nextId: int
  var readWhileClosed: bool

  action init = all {
    ib' = AGENTS.mapBy(_ => fresh),
    sess' = AGENTS.mapBy(_ => idle),
    seen' = AGENTS.mapBy(_ => List()),
    accepted' = AGENTS.mapBy(_ => List()),
    dropped' = AGENTS.mapBy(_ => List()),
    nextId' = 0,
    readWhileClosed' = false,
  }

  // Apply an inbox step for `a`: hand its steers to the session, record what the model read.
  action apply(a: str, o: Out, s: Session, r: List[Msg]): bool = all {
    ib' = ib.set(a, onRead(o.inbox, r)),
    sess' = sess.set(a, steer(s, o.steer)),
    seen' = seen.set(a, seen.get(a).concat(o.result).concat(r)),
    dropped' = dropped.set(a, dropped.get(a).concat(o.dropped)),
    readWhileClosed' = if (ib.get(a).phase == Closed and r.concat(o.result).length() > 0) true else readWhileClosed,
  }

  action send(a: str, k: Kind): bool = {
    val m = { id: nextId, kind: k }
    val o = onSend(ib.get(a), m)
    all {
      nextId < MESSAGES,
      nextId' = nextId + 1,
      accepted' = if (o.refused) accepted else accepted.set(a, accepted.get(a).append(m)),
      apply(a, o, sess.get(a), List()),
    }
  }

  action sessionUp(a: str): bool = {
    val o = onSessionUp(ib.get(a))
    val r = runStart(sess.get(a), o.prompt)
    all { ib.get(a).phase == Starting, apply(a, o, r.session, r.read), accepted' = accepted, nextId' = nextId }
  }

  // Root's idle-gated delivery, or a child's loop, starts a turn for what is held; a user may too.
  action turnStarted(a: str): bool = {
    val o = onTurnStarted(ib.get(a))
    val r = runStart(sess.get(a), o.prompt)
    all { ib.get(a).phase == Idle, not(sess.get(a).streaming), apply(a, o, r.session, r.read), accepted' = accepted, nextId' = nextId }
  }

  action piModelStep(a: str): bool = {
    val s = sess.get(a)
    val r = modelStep(s)
    all { s.streaming, not(s.inTool), not(s.ending), ib.get(a).phase == Busy,
      apply(a, outcome(ib.get(a)), r.session, r.read), accepted' = accepted, nextId' = nextId }
  }

  action waitStarted(a: str): bool = {
    val s = sess.get(a)
    all { s.streaming, not(s.inTool), not(s.ending), ib.get(a).phase == Busy,
      apply(a, onWaitStarted(ib.get(a)), { ...s, inTool: true }, List()), accepted' = accepted, nextId' = nextId }
  }

  action waitEnded(a: str): bool = {
    val s = sess.get(a)
    all { ib.get(a).phase == Waiting, ib.get(a).from == Busy,
      apply(a, onWaitEnded(ib.get(a)), { ...s, inTool: false }, List()), accepted' = accepted, nextId' = nextId }
  }

  // A child's loop waits on its runs between turns; what it receives opens its next turn.
  action loopWaitStarted(a: str): bool = all {
    ib.get(a).phase == Idle, not(sess.get(a).streaming),
    apply(a, onWaitStarted(ib.get(a)), sess.get(a), List()), accepted' = accepted, nextId' = nextId,
  }

  action loopWaitEnded(a: str): bool = {
    val o = onWaitEnded(ib.get(a))
    val r = runStart(sess.get(a), o.result)
    all { ib.get(a).phase == Waiting, ib.get(a).from == Idle,
      apply(a, { ...o, result: List(), inbox: { ...o.inbox, phase: if (o.result.length() > 0) Busy else Idle } },
        if (o.result.length() > 0) r.session else sess.get(a), if (o.result.length() > 0) r.read else List()),
      accepted' = accepted, nextId' = nextId }
  }

  action piWouldStop(a: str): bool = {
    val s = sess.get(a)
    val r = wouldStop(s)
    all { s.streaming, not(s.inTool), not(s.ending), s.steerQ.length() == 0, ib.get(a).phase == Busy,
      apply(a, outcome(ib.get(a)), r.session, r.read), accepted' = accepted, nextId' = nextId }
  }

  action piEndCheck(a: str): bool = {
    val s = sess.get(a)
    all { s.ending, ib.get(a).phase == Busy,
      apply(a, outcome(ib.get(a)), endCheck(s), List()), accepted' = accepted, nextId' = nextId }
  }

  action turnEnded(a: str): bool = {
    val s = sess.get(a)
    all { s.settling, ib.get(a).phase == Busy,
      apply(a, onTurnEnded(ib.get(a)), clear(runEnded(s)), List()), accepted' = accepted, nextId' = nextId }
  }

  action close(a: str): bool = all {
    ib.get(a).phase != Closed,
    apply(a, onClose(ib.get(a)), idle, List()), accepted' = accepted, nextId' = nextId,
  }

  action step = {
    nondet a = AGENTS.oneOf()
    nondet k = Set(Steer, FollowUp).oneOf()
    any { send(a, k), sessionUp(a), turnStarted(a), piModelStep(a), waitStarted(a), waitEnded(a), loopWaitStarted(a), loopWaitEnded(a), piWouldStop(a), piEndCheck(a), turnEnded(a), close(a) }
  }

  pure def count(l: List[Msg], id: int): int = l.foldl(0, (n, m) => if (m.id == id) n + 1 else n)

  // Each agent reads its messages in the order they were sent.
  val inOrder = AGENTS.forall(a => seen.get(a).indices().forall(i => i == 0 or seen.get(a)[i - 1].id < seen.get(a)[i].id))

  // Every accepted message is in exactly one place: read, held, queued in the session, or dropped by close.
  val exactlyOnce = AGENTS.forall(a => accepted.get(a).foldl(true, (ok, m) => ok and
    count(seen.get(a), m.id) + count(ib.get(a).held, m.id) + count(sess.get(a).steerQ, m.id)
      + count(sess.get(a).followQ, m.id) + count(dropped.get(a), m.id) == 1))

  val nothingReadWhileClosed = not(readWhileClosed)

  // Nothing waits in a session with no run going to read it: only a later run would, and none may come.
  val nothingStranded = AGENTS.forall(a => sess.get(a).streaming or sess.get(a).settling or
    (sess.get(a).steerQ.length() == 0 and sess.get(a).followQ.length() == 0))

  // A wait between turns with something held has something to end with, so it ends.
  val waitsWake = AGENTS.forall(a => {
    val i = ib.get(a)
    not(i.phase == Waiting and i.from == Idle and i.held.length() > 0 and not(i.woken))
  })

  val safe = inOrder and exactlyOnce and nothingReadWhileClosed and nothingStranded and waitsWake

  // Reachability witnesses: each should be violated, showing the model reads messages at all.
  val noAgentReadsThree = AGENTS.forall(a => seen.get(a).length() < 3)
  val noWaitReportsAMessage = AGENTS.forall(a => ib.get(a).phase != Waiting or ib.get(a).held.length() == 0)
}

module agents {
  import runtime(AGENTS = Set("root", "child"), MESSAGES = 4).*
}

// What `quint verify` can explore within a pull request's time: one agent's inbox over Pi,
// and the smallest composition in which agents interact.
module oneAgent {
  import runtime(AGENTS = Set("child"), MESSAGES = 3).*
}

module twoAgents {
  import runtime(AGENTS = Set("root", "child"), MESSAGES = 2).*
}
