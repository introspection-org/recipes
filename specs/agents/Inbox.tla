------------------------------- MODULE Inbox -------------------------------
\* One agent's inbox as an explicit machine: the only way a message reaches its session.
\* Every operation is a command applied in arrival order; each returns what to hand the session.
\* src/child/messages.ts's AgentInbox implements it.
EXTENDS Pi, TLC

\* held: accepted, not yet handed over. handed: given to the session, not yet read.
\* from: where a wait started. woken: the wait has something to end with.
Fresh == [phase |-> "Starting", held |-> <<>>, handed |-> <<>>, from |-> "Busy", woken |-> FALSE]

\* steer: hand these to the session as steers now. prompt: they open the turn that starts.
\* result: a wait's result. dropped: never read because the run closed.
Outcome(ib) == [inbox |-> ib, refused |-> FALSE, steer |-> <<>>, prompt |-> <<>>,
                result |-> <<>>, dropped |-> <<>>]

OnSend(ib, m) ==
  CASE ib.phase = "Closed" -> [Outcome(ib) EXCEPT !.refused = TRUE]
    \* Held follow-ups go ahead of a steer, so none lands after a newer message.
    [] ib.phase = "Busy" /\ m.kind = "Steer" ->
         [Outcome([ib EXCEPT !.held = <<>>, !.handed = ib.handed \o Append(ib.held, m)])
            EXCEPT !.steer = Append(ib.held, m)]
    [] ib.phase = "Waiting" -> Outcome([ib EXCEPT !.held = Append(@, m), !.woken = TRUE])
    [] OTHER -> Outcome([ib EXCEPT !.held = Append(@, m)])

\* The session is up, or a turn starts: what is held opens it.
OnTurnStarted(ib) == [Outcome([ib EXCEPT !.phase = "Busy", !.held = <<>>]) EXCEPT !.prompt = ib.held]
OnSessionUp(ib) == OnTurnStarted(ib)

\* Between turns, what is held is what the agent waits for; in a turn, held follow-ups wait for its end.
OnWaitStarted(ib) ==
  Outcome([ib EXCEPT !.phase = "Waiting", !.from = ib.phase,
                     !.woken = ib.phase = "Idle" /\ ib.held # <<>>])

\* A wait ends however it ends (its target settled, a message, an abort) with everything held,
\* unless the session still has an older message to read: then they queue behind it.
OnWaitEnded(ib) ==
  IF ib.from = "Idle" \/ ib.handed = <<>>
  THEN [Outcome([ib EXCEPT !.phase = ib.from, !.held = <<>>, !.woken = FALSE]) EXCEPT !.result = ib.held]
  ELSE [Outcome([ib EXCEPT !.phase = "Busy", !.held = <<>>, !.handed = ib.handed \o ib.held,
                           !.woken = FALSE]) EXCEPT !.steer = ib.held]

\* The session read these (Pi announced them).
OnRead(ib, ms) ==
  [ib EXCEPT !.handed = SelectSeq(@, LAMBDA h : \A i \in 1..Len(ms) : ms[i].id # h.id)]

\* The turn is over: anything handed over and not read is taken back among what is held, with
\* unsent, what the turn opened with but never prompted (it stopped first), in send order.
OnTurnEnded(ib, unsent) ==
  IF ib.phase = "Closed" THEN [Outcome(ib) EXCEPT !.dropped = unsent]
  ELSE Outcome([ib EXCEPT !.phase = "Idle", !.handed = <<>>,
                          !.held = SortSeq(ib.handed \o unsent \o ib.held, LAMBDA x, y : x.id < y.id)])

OnClose(ib) ==
  [Outcome([ib EXCEPT !.phase = "Closed", !.held = <<>>, !.handed = <<>>, !.woken = FALSE])
     EXCEPT !.dropped = ib.handed \o ib.held]
=============================================================================
