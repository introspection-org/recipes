------------------------------ MODULE Runtime ------------------------------
\* The agent runtime as Recipes drives it, composed over Pi's session (Pi.tla) with one Inbox
\* (Inbox.tla) per agent. The run lifecycle, session slots, waits, completion delivery and batches
\* plug in here (their models of the code before the inbox are in today/).
\*
\* Pi assumptions, read against @earendil-works/pi-coding-agent and pi-agent-core 1.5.2
\* and pinned by test/pi-session-assumptions.test.ts against a real session:
\*   A1 steer/followUp queue on the session whether or not a run is going; nothing drops them.
\*   A2 a run starts with its prompt, then polls the steering queue.
\*   A3 steers are read between model calls, after the current tool call ends.
\*   A4 a run that would stop reads its follow-ups and goes on; with none it emits agent_end.
\*   A5 isStreaming (so !isIdle) stays true through agent_end's listeners; anything queued by
\*      then gets a fresh run (AgentSession), and only what is queued after that last check
\*      waits for the next prompt.
\*   A6 clearQueue empties both queues, returning the steers and follow-ups session.steer/followUp queued.
\*   A7 sendMessage with triggerTurn starts a turn on an idle session, and queues per
\*      deliverAs while one streams.
\*   A8 an extension message steered into a streaming session is announced by message_end as it
\*      is read, which is how root's inbox knows what Pi has read (root has no clearQueue).
EXTENDS Inbox

\* Stops: a turn opens and is prompted in two steps, and a close or an interrupt can land between
\* them. Bug: "none", or the fix it reverts (cases.tsv).
CONSTANTS Agents, Messages, Stops, Bug

VARIABLES ib, sess, seen, accepted, dropped, nextId, readWhileClosed,
          opened, opening, stopped, promptedWhileStopped

stops == <<opened, opening, stopped, promptedWhileStopped>>
vars == <<ib, sess, seen, accepted, dropped, nextId, readWhileClosed, stops>>

Init ==
  /\ ib = [a \in Agents |-> Fresh]
  /\ sess = [a \in Agents |-> IdleSession]
  /\ seen = [a \in Agents |-> <<>>]
  /\ accepted = [a \in Agents |-> <<>>]
  /\ dropped = [a \in Agents |-> <<>>]
  /\ nextId = 0
  /\ readWhileClosed = FALSE
  \* A turn opened and not yet prompted, what it opened with, and whether it was interrupted.
  /\ opened = [a \in Agents |-> FALSE]
  /\ opening = [a \in Agents |-> <<>>]
  /\ stopped = [a \in Agents |-> FALSE]
  /\ promptedWhileStopped = FALSE

\* The fixes cases.tsv reverts, one at a time.
send(ib1, m) ==
  IF Bug = "acceptAfterClose" /\ ib1.phase = "Closed" THEN OnSend([ib1 EXCEPT !.phase = "Busy"], m)
  ELSE OnSend(ib1, m)
waitEnd(ib1) ==
  IF Bug = "waitResultAhead"
  THEN [OnWaitEnded([ib1 EXCEPT !.handed = <<>>]) EXCEPT !.inbox.handed = ib1.handed]
  ELSE OnWaitEnded(ib1)

\* Apply an inbox step for a: hand its steers to the session, record what the model read.
Apply(a, o, s, r) ==
  /\ ib' = [ib EXCEPT ![a] = OnRead(o.inbox, r)]
  /\ sess' = [sess EXCEPT ![a] = Steer(s, o.steer)]
  /\ seen' = [seen EXCEPT ![a] = @ \o o.result \o r]
  /\ dropped' = [dropped EXCEPT ![a] = @ \o o.dropped]
  /\ readWhileClosed' = (readWhileClosed \/ (ib[a].phase = "Closed" /\ r \o o.result # <<>>))

Same == UNCHANGED <<accepted, nextId>>

Send(a, k) ==
  LET m == [id |-> nextId, kind |-> k]
      o == send(ib[a], m)
  IN /\ nextId < Messages
     /\ nextId' = nextId + 1
     /\ accepted' = IF o.refused THEN accepted ELSE [accepted EXCEPT ![a] = Append(@, m)]
     /\ Apply(a, o, sess[a], <<>>)
     /\ UNCHANGED stops

\* Without Stops a turn's opening is its prompt; with them, Open and Prompt are two steps.
Open(a, o) ==
  IF Stops
  THEN /\ Apply(a, [o EXCEPT !.prompt = <<>>], sess[a], <<>>)
       /\ opened' = [opened EXCEPT ![a] = TRUE]
       /\ opening' = [opening EXCEPT ![a] = o.prompt]
       /\ stopped' = [stopped EXCEPT ![a] = FALSE]
       /\ UNCHANGED promptedWhileStopped
  ELSE LET r == RunStart(sess[a], o.prompt)
       IN Apply(a, o, r.session, r.read) /\ UNCHANGED stops

SessionUp(a) == ib[a].phase = "Starting" /\ Open(a, OnSessionUp(ib[a])) /\ Same

\* Root's idle-gated delivery, or a child's loop, starts a turn for what is held; a user may too.
TurnStarted(a) ==
  /\ ib[a].phase = "Idle"
  /\ ~sess[a].streaming
  /\ Open(a, OnTurnStarted(ib[a]))
  /\ Same

isStopped(a) == stopped[a] \/ ib[a].phase = "Closed"

\* Recheck the stop after the inbox await, before prompting.
Prompt(a) ==
  LET r == RunStart(sess[a], opening[a])
  IN /\ opened[a]
     /\ Bug = "promptAfterStop" \/ ~isStopped(a)
     /\ Apply(a, Outcome(ib[a]), r.session, r.read)
     /\ opened' = [opened EXCEPT ![a] = FALSE]
     /\ opening' = [opening EXCEPT ![a] = <<>>]
     /\ promptedWhileStopped' = (promptedWhileStopped \/ isStopped(a))
     /\ UNCHANGED stopped
     /\ Same

\* An interrupt between the turn opening and its prompt.
Interrupt(a) ==
  /\ opened[a] /\ ~stopped[a]
  /\ stopped' = [stopped EXCEPT ![a] = TRUE]
  /\ UNCHANGED <<ib, sess, seen, accepted, dropped, nextId, readWhileClosed, opened, opening, promptedWhileStopped>>

\* Stopped first: the turn ends with what it opened with (turnEnded(unsent)), unprompted.
StoppedBeforePrompt(a) ==
  /\ opened[a] /\ isStopped(a) /\ Bug # "promptAfterStop"
  /\ IF Bug = "dropOnStop"
     THEN Apply(a, Outcome(ib[a]), sess[a], <<>>)
     ELSE Apply(a, OnTurnEnded(ib[a], opening[a]), Clear(sess[a]), <<>>)
  /\ opened' = [opened EXCEPT ![a] = FALSE]
  /\ opening' = [opening EXCEPT ![a] = <<>>]
  /\ UNCHANGED <<stopped, promptedWhileStopped>>
  /\ Same

PiModelStep(a) ==
  LET s == sess[a]
      r == ModelStep(s)
  IN /\ s.streaming /\ ~s.inTool /\ ~s.ending /\ ib[a].phase = "Busy"
     /\ Apply(a, Outcome(ib[a]), r.session, r.read) /\ Same /\ UNCHANGED stops

WaitStarted(a) ==
  LET s == sess[a]
  IN /\ s.streaming /\ ~s.inTool /\ ~s.ending /\ ib[a].phase = "Busy"
     /\ Apply(a, OnWaitStarted(ib[a]), [s EXCEPT !.inTool = TRUE], <<>>) /\ Same /\ UNCHANGED stops

WaitEnded(a) ==
  /\ ib[a].phase = "Waiting" /\ ib[a].from = "Busy"
  /\ Apply(a, waitEnd(ib[a]), [sess[a] EXCEPT !.inTool = FALSE], <<>>) /\ Same /\ UNCHANGED stops

\* A child's loop waits on its runs between turns; what it receives opens its next turn.
LoopWaitStarted(a) ==
  /\ ib[a].phase = "Idle" /\ ~sess[a].streaming
  /\ Apply(a, OnWaitStarted(ib[a]), sess[a], <<>>) /\ Same /\ UNCHANGED stops

LoopWaitEnded(a) ==
  LET o == waitEnd(ib[a])
      r == RunStart(sess[a], o.result)
      go == o.result # <<>>
  IN /\ ib[a].phase = "Waiting" /\ ib[a].from = "Idle"
     /\ Apply(a, [o EXCEPT !.result = <<>>, !.inbox.phase = IF go THEN "Busy" ELSE "Idle"],
              IF go THEN r.session ELSE sess[a], IF go THEN r.read ELSE <<>>)
     /\ Same /\ UNCHANGED stops

PiWouldStop(a) ==
  LET s == sess[a]
      r == WouldStop(s)
  IN /\ s.streaming /\ ~s.inTool /\ ~s.ending /\ s.steerQ = <<>> /\ ib[a].phase = "Busy"
     /\ Apply(a, Outcome(ib[a]), r.session, r.read) /\ Same /\ UNCHANGED stops

PiEndCheck(a) ==
  /\ sess[a].ending /\ ib[a].phase = "Busy"
  /\ Apply(a, Outcome(ib[a]), EndCheck(sess[a]), <<>>) /\ Same /\ UNCHANGED stops

\* The child's turn end takes back what its session holds unread (clearQueue).
TurnEnded(a) ==
  LET s == sess[a]
  IN /\ s.settling /\ ib[a].phase = "Busy"
     /\ IF Bug = "noTakeBack"
        THEN Apply(a, Outcome([ib[a] EXCEPT !.phase = "Idle"]), RunEnded(s), <<>>)
        ELSE Apply(a, OnTurnEnded(ib[a], <<>>), Clear(RunEnded(s)), <<>>)
     /\ Same /\ UNCHANGED stops

Close(a) ==
  /\ ib[a].phase # "Closed"
  /\ Apply(a, OnClose(ib[a]), IdleSession, <<>>) /\ Same /\ UNCHANGED stops

Next ==
  \E a \in Agents :
    \/ \E k \in Kinds : Send(a, k)
    \/ SessionUp(a) \/ TurnStarted(a) \/ PiModelStep(a) \/ WaitStarted(a) \/ WaitEnded(a)
    \/ LoopWaitStarted(a) \/ LoopWaitEnded(a) \/ PiWouldStop(a) \/ PiEndCheck(a) \/ TurnEnded(a)
    \/ Close(a)
    \/ Stops /\ (Prompt(a) \/ Interrupt(a) \/ StoppedBeforePrompt(a))

Spec == Init /\ [][Next]_vars

Count(l, id) == Len(SelectSeq(l, LAMBDA m : m.id = id))

\* Each agent reads its messages in the order they were sent.
inOrder == \A a \in Agents : \A i \in 2..Len(seen[a]) : seen[a][i - 1].id < seen[a][i].id

\* Every accepted message is in exactly one place: read, held, opening a turn, queued in the
\* session, or dropped by close.
exactlyOnce ==
  \A a \in Agents : \A j \in 1..Len(accepted[a]) :
    LET id == accepted[a][j].id
    IN Count(seen[a], id) + Count(ib[a].held, id) + Count(opening[a], id) + Count(sess[a].steerQ, id)
         + Count(sess[a].followQ, id) + Count(dropped[a], id) = 1

nothingReadWhileClosed == ~readWhileClosed

\* Nothing waits in a session with no run going to read it: only a later run would, and none may come.
nothingStranded ==
  \A a \in Agents : sess[a].streaming \/ sess[a].settling \/ opened[a]
                    \/ (sess[a].steerQ = <<>> /\ sess[a].followQ = <<>>)

\* A wait between turns with something held has something to end with, so it ends.
waitsWake ==
  \A a \in Agents : ~(ib[a].phase = "Waiting" /\ ib[a].from = "Idle" /\ ib[a].held # <<>> /\ ~ib[a].woken)

\* A run stopped between its turn opening and its prompt is never prompted.
promptOnlyWhileRunning == ~promptedWhileStopped

safe == inOrder /\ exactlyOnce /\ nothingReadWhileClosed /\ nothingStranded /\ waitsWake
        /\ promptOnlyWhileRunning

\* Reachability witnesses: each should be violated, showing the model reads messages at all.
noAgentReadsThree == \A a \in Agents : Len(seen[a]) < 3
noWaitReportsAMessage == \A a \in Agents : ib[a].phase # "Waiting" \/ ib[a].held = <<>>
noTurnStopsBeforePrompt == \A a \in Agents : ~(opened[a] /\ isStopped(a))
=============================================================================
