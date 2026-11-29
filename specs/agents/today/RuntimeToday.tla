---------------------------- MODULE RuntimeToday ----------------------------
\* Agent messaging over Pi as it was, root and one child, to find what that code allows.
EXTENDS InboxToday

\* CloseAfterChain: close only once the delivery chain is empty, which shuts one window to find the others.
CONSTANTS Messages, CloseAfterChain

Agents == {"root", "child"}

\* running: the run takes messages (accepting()); root always does. between: a child's
\* delegated-runs loop between its turns. finished: the child finished on its own (its loop
\* found nothing to do), not closed by its parent.
VARIABLES ib, sess, seen, accepted, dropped, running, between, nextId, finished

vars == <<ib, sess, seen, accepted, dropped, running, between, nextId, finished>>

Init ==
  /\ ib = [a \in Agents |-> Fresh]
  /\ sess = [a \in Agents |-> IdleSession]
  /\ seen = [a \in Agents |-> <<>>]
  /\ accepted = [a \in Agents |-> <<>>]
  /\ dropped = [a \in Agents |-> <<>>]
  /\ running = [a \in Agents |-> TRUE]
  /\ between = FALSE
  /\ nextId = 0
  /\ finished = FALSE

\* Root is busy until its session settles and isIdle() holds.
Busy(a, s) == a = "child" \/ s.streaming \/ s.settling

\* Hand messages to a's session: a child's runner queues them; root's sendMessage queues while
\* streaming (A7) and otherwise starts a turn with them.
Hand(a, s, ms) ==
  IF ms = <<>> THEN [session |-> s, read |-> <<>>]
  ELSE IF a = "child" \/ s.streaming
  THEN [session |-> [s EXCEPT !.steerQ = @ \o SelectSeq(ms, LAMBDA m : m.kind = "Steer"),
                              !.followQ = @ \o SelectSeq(ms, LAMBDA m : m.kind = "FollowUp")],
        read |-> <<>>]
  ELSE RunStart(s, ms)

Keep == UNCHANGED <<accepted, dropped, running, between, nextId, finished>>

Upd(a, i, s, r) ==
  /\ ib' = [ib EXCEPT ![a] = i]
  /\ sess' = [sess EXCEPT ![a] = s]
  /\ seen' = [seen EXCEPT ![a] = @ \o r]

Send(a, k) ==
  LET m == [id |-> nextId, kind |-> k]
  IN /\ nextId < Messages
     /\ running[a]
     /\ ib' = [ib EXCEPT ![a].chain = Append(@, Deliver(m))]
     /\ accepted' = [accepted EXCEPT ![a] = Append(@, m)]
     /\ nextId' = nextId + 1
     /\ UNCHANGED <<sess, seen, dropped, running, between, finished>>

\* The promise chain runs its next operation.
ChainStep(a) ==
  LET i == ib[a]
      rest == [i EXCEPT !.chain = Tail(@)]
      d == IF Head(i.chain).op = "Deliver" THEN DeliverNow(rest, Head(i.chain).msg, Busy(a, sess[a]))
           ELSE FlushHeld(rest)
      r == Hand(a, sess[a], d.hand)
  IN i.chain # <<>> /\ Upd(a, d.inbox, r.session, r.read) /\ Keep

SessionUp(a) ==
  LET r == RunStart(sess[a], ib[a].held)
  IN /\ ib[a].starting /\ running[a]
     /\ Upd(a, [ib[a] EXCEPT !.starting = FALSE, !.held = <<>>], r.session, r.read) /\ Keep

PiModelStep(a) ==
  LET s == sess[a]
      r == ModelStep(s)
  IN s.streaming /\ ~s.inTool /\ ~s.ending /\ Upd(a, ib[a], r.session, r.read) /\ Keep

PiWouldStop(a) ==
  LET s == sess[a]
      r == WouldStop(s)
  IN s.streaming /\ ~s.inTool /\ ~s.ending /\ s.steerQ = <<>> /\ Upd(a, ib[a], r.session, r.read) /\ Keep

PiEndCheck(a) == sess[a].ending /\ Upd(a, ib[a], EndCheck(sess[a]), <<>>) /\ Keep

\* The session settles; for the child, its prompt resolves and its delegated loop takes over.
RunEnds(a) ==
  /\ sess[a].settling
  /\ sess' = [sess EXCEPT ![a] = RunEnded(@)]
  /\ between' = IF a = "child" THEN TRUE ELSE between
  /\ UNCHANGED <<ib, seen, accepted, dropped, running, nextId, finished>>

\* Root's idle-gated delivery flushes what is held.
RootFlush ==
  /\ ~sess["root"].streaming /\ ib["root"].held # <<>>
  /\ Upd("root", [ib["root"] EXCEPT !.chain = Append(@, Flush)], sess["root"], <<>>) /\ Keep

\* An agent wait in a tool call (root, or a child mid-turn), or a child's loop waiting on its runs.
WaitStarts(a) ==
  LET s == sess[a]
      inTurn == s.streaming /\ ~s.inTool /\ ~s.ending
  IN /\ ~ib[a].waiting /\ ~ib[a].finalizing
     /\ inTurn \/ (a = "child" /\ between /\ running[a])
     /\ Upd(a, [ib[a] EXCEPT !.waiting = TRUE, !.resolved = FALSE, !.got = <<>>],
            [s EXCEPT !.inTool = inTurn], <<>>)
     /\ Keep

\* The message branch wins: its messages are the wait's result (a child's loop prompts with them).
WaitReports(a) ==
  LET i == [ib[a] EXCEPT !.waiting = FALSE, !.resolved = FALSE, !.got = <<>>]
      s == sess[a]
      r == RunStart(s, ib[a].got)
  IN /\ ib[a].waiting /\ ib[a].resolved
     /\ IF s.inTool
        THEN Upd(a, i, [s EXCEPT !.inTool = FALSE], ib[a].got) /\ Keep
        ELSE /\ Upd(a, i, r.session, r.read)
             /\ between' = FALSE
             /\ UNCHANGED <<accepted, dropped, running, nextId, finished>>

\* What it waited on settles first: listening aborts, and what the waiter got is late.
WaitSettles(a) ==
  /\ ib[a].waiting
  /\ Upd(a, [ib[a] EXCEPT !.waiting = FALSE, !.resolved = FALSE, !.got = <<>>, !.finalizing = TRUE,
                          !.late = ib[a].got], sess[a], <<>>)
  /\ Keep

\* After await message: restore what was late, then a tool wait returns everything held.
WaitFinally(a) ==
  LET restored == ib[a].late \o ib[a].held
      s == sess[a]
  IN /\ ib[a].finalizing
     /\ IF s.inTool
        THEN Upd(a, [ib[a] EXCEPT !.finalizing = FALSE, !.late = <<>>, !.held = <<>>],
                 [s EXCEPT !.inTool = FALSE], restored)
        ELSE Upd(a, [ib[a] EXCEPT !.finalizing = FALSE, !.late = <<>>, !.held = restored], s, <<>>)
     /\ Keep

\* The child's loop with nothing to wait on: a prompt for what is held, or it finishes.
LoopNext ==
  LET i == ib["child"]
      r == RunStart(sess["child"], i.held)
  IN /\ between /\ running["child"] /\ ~i.waiting /\ ~i.finalizing
     /\ ~CloseAfterChain \/ i.chain = <<>>
     /\ IF i.held # <<>>
        THEN /\ Upd("child", [i EXCEPT !.held = <<>>], r.session, r.read)
             /\ between' = FALSE
             /\ UNCHANGED <<accepted, dropped, running, nextId, finished>>
        ELSE /\ running' = [running EXCEPT !["child"] = FALSE]
             /\ between' = FALSE
             /\ finished' = TRUE
             /\ UNCHANGED <<ib, sess, seen, accepted, dropped, nextId>>

\* The parent closes or interrupts the child: its run ends, what is held is dropped.
CloseChild ==
  LET i == ib["child"]
  IN /\ running["child"]
     /\ ~CloseAfterChain \/ i.chain = <<>>
     /\ ib' = [ib EXCEPT !["child"] = [i EXCEPT !.held = <<>>, !.waiting = FALSE, !.resolved = FALSE, !.got = <<>>]]
     /\ dropped' = [dropped EXCEPT !["child"] = @ \o i.held \o i.got]
     /\ sess' = [sess EXCEPT !["child"] = [RunEnded(@) EXCEPT !.inTool = FALSE]]
     /\ running' = [running EXCEPT !["child"] = FALSE]
     /\ between' = FALSE
     /\ UNCHANGED <<seen, accepted, nextId, finished>>

Next ==
  \/ \E a \in Agents :
       \/ \E k \in Kinds : Send(a, k)
       \/ ChainStep(a) \/ SessionUp(a) \/ PiModelStep(a) \/ PiWouldStop(a) \/ PiEndCheck(a)
       \/ RunEnds(a) \/ WaitStarts(a) \/ WaitReports(a) \/ WaitSettles(a) \/ WaitFinally(a)
  \/ RootFlush \/ LoopNext \/ CloseChild

Spec == Init /\ [][Next]_vars

Count(l, id) == Len(SelectSeq(l, LAMBDA m : m.id = id))
InChain(l, id) == Len(SelectSeq(l, LAMBDA o : o.op = "Deliver" /\ o.msg.id = id))

inOrder == \A a \in Agents : \A i \in 2..Len(seen[a]) : seen[a][i - 1].id < seen[a][i].id

exactlyOnce ==
  \A a \in Agents : \A j \in 1..Len(accepted[a]) :
    LET id == accepted[a][j].id
        i == ib[a]
    IN Count(seen[a], id) + Count(i.held, id) + Count(i.got, id) + Count(i.late, id)
         + InChain(i.chain, id) + Count(sess[a].steerQ, id) + Count(sess[a].followQ, id)
         + Count(dropped[a], id) = 1

\* A finished child reads nothing more; root reads its queue only when a turn starts, which nothing requests.
nothingStranded ==
  \A a \in Agents :
    LET s == sess[a]
    IN ~(s.steerQ \o s.followQ # <<>> /\ ~s.streaming
         /\ (~running[a] \/ (a = "root" /\ ib[a].held = <<>> /\ ib[a].chain = <<>>)))

\* A child that finishes on its own leaves nothing unread in its session.
nothingStrandedAtFinish == ~(finished /\ sess["child"].steerQ \o sess["child"].followQ # <<>>)

\* Root has nothing queued in its session while no run is going and nothing would start one.
rootNothingStranded ==
  LET s == sess["root"]
  IN ~(~s.streaming /\ s.steerQ \o s.followQ # <<>> /\ ib["root"].held = <<>> /\ ib["root"].chain = <<>>)

\* Nothing is handed to a run that has finished or was closed.
nothingToAClosedRun == \A a \in Agents : running[a] \/ ib[a].chain = <<>>
=============================================================================
