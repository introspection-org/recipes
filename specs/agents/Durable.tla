------------------------------ MODULE Durable ------------------------------
\* One AG-UI request served from a durable conversation (`src/ag-ui/durable-agent.ts`): it opens a
\* watch, submits the caller's turn under the run id, reports that run from the watched views, and
\* decides what a closed connection means. The conversation is an environment the source does not
\* change, shared with one other submission that may arrive before or after this request's.
\*
\* Assumptions about the conversation, each checked against a real one by
\* `self-hosting/pi-durable/scripts/assumptions.mjs`:
\*   D1  One run works at a time. A turn submitted while a run works queues behind it and starts
\*       when that run answers.
\*   D2  A submission's own abort answers in one step: a queued turn is withdrawn, a turn whose run
\*       has started answers `already_placed`, a finished one `settled`.
\*   D3  Aborting the conversation stops the run that is working and withdraws every queued turn,
\*       whoever submitted them.
\*   D4  A turn submitted again under the same request id is the same submission, so a finished
\*       run retried is already settled.
\*
\* `Bug` reverts one fix at a time:
\*   "submitAfterLeft"          the turn is submitted for a client that has already left
\*   "noCheckAfterSubmit"       a disconnect while the turn is being submitted is never acted on
\*   "abortBeforeSubmit"        a disconnect aborts the conversation before this turn exists
\*   "alwaysAbortConversation"  stopping the turn always aborts the conversation, queued or not
\*   "reportAnyRun"             a view is reported whichever run it shows
EXTENDS Naturals

CONSTANTS
  Mode,   \* what a closed connection means: "abort" or "detach"
  Start,  \* "fresh", or "settled" for a finished run retried under its run id
  Bug

VARIABLES
  mine,               \* this request's turn: none, submitting, queued, running, settled, withdrawn, stopped
  other,              \* the other submission: absent, queued, running, settled, withdrawn, stopped
  otherAhead,         \* the other submission existed before this request's turn did
  pc,                 \* the request: opening, armed, submitting, submitted, streaming, stopping, aborting, done
  connected,
  listener,           \* the request listens for the connection closing
  left,               \* the connection closed before the request finished
  handled,            \* the request acted on the connection closing
  submittedAfterLeft, \* the turn was submitted for a client that, in abort mode, had already left
  reported            \* whose output the request has reported under its run id
vars == <<mine, other, otherAhead, pc, connected, listener, left, handled, submittedAfterLeft, reported>>

Finished == {"settled", "withdrawn", "stopped"}

Init ==
  /\ mine = (IF Start = "settled" THEN "settled" ELSE "none")
  /\ other = "absent" /\ otherAhead = FALSE
  /\ pc = "opening" /\ connected = TRUE /\ listener = FALSE
  /\ left = FALSE /\ handled = FALSE /\ submittedAfterLeft = FALSE
  /\ reported = {}

\* D3: what aborting the conversation does to each turn.
Aborted(turn) ==
  CASE turn = "running" -> "stopped"
    [] turn = "queued" -> "withdrawn"
    [] OTHER -> turn

----------------------------------------------------------------------------
\* The conversation.

\* D1: the other submission arrives at any time, and queues when a run is working.
OtherArrives ==
  /\ other = "absent"
  /\ other' = (IF mine = "running" THEN "queued" ELSE "running")
  /\ otherAhead' = (mine \in {"none", "submitting"})
  /\ UNCHANGED <<mine, pc, connected, listener, left, handled, submittedAfterLeft, reported>>

OtherSettles ==
  /\ other = "running" /\ other' = "settled"
  /\ mine' = (IF mine = "queued" THEN "running" ELSE mine)
  /\ UNCHANGED <<otherAhead, pc, connected, listener, left, handled, submittedAfterLeft, reported>>

MineSettles ==
  /\ mine = "running" /\ mine' = "settled"
  /\ other' = (IF other = "queued" THEN "running" ELSE other)
  /\ UNCHANGED <<otherAhead, pc, connected, listener, left, handled, submittedAfterLeft, reported>>

----------------------------------------------------------------------------
\* The request.

\* The watch opens, and only then does the request listen for the connection closing.
Open ==
  /\ pc = "opening" /\ pc' = "armed" /\ listener' = TRUE
  /\ UNCHANGED <<mine, other, otherAhead, connected, left, handled, submittedAfterLeft, reported>>

\* Before submitting: a client that asked for a disconnect to stop the run, and has left, gets none.
Arm ==
  /\ pc = "armed"
  /\ IF Mode = "abort" /\ ~connected /\ Bug # "submitAfterLeft"
       THEN /\ pc' = "done" /\ handled' = TRUE
            /\ UNCHANGED <<mine, submittedAfterLeft>>
       ELSE /\ pc' = "submitting"
            /\ mine' = (IF mine = "none" THEN "submitting" ELSE mine)
            /\ submittedAfterLeft' = (Mode = "abort" /\ ~connected /\ mine = "none")
            /\ UNCHANGED handled
  /\ UNCHANGED <<other, otherAhead, connected, listener, left, reported>>

\* D1, D4: the submission is stored. A finished run retried stays settled.
Commit ==
  /\ pc = "submitting" /\ pc' = "submitted"
  /\ mine' = (IF mine = "submitting" THEN (IF other = "running" THEN "queued" ELSE "running") ELSE mine)
  /\ UNCHANGED <<other, otherAhead, connected, listener, left, handled, submittedAfterLeft, reported>>

\* After submitting: a disconnect that landed meanwhile found no turn to stop, so it is acted on here.
AfterSubmit ==
  /\ pc = "submitted"
  /\ IF connected
       THEN pc' = "streaming" /\ UNCHANGED handled
       ELSE IF Mode = "detach"
         THEN pc' = "done" /\ UNCHANGED handled
         ELSE IF Bug = "noCheckAfterSubmit"
           THEN pc' = "streaming" /\ UNCHANGED handled
           ELSE pc' = "stopping" /\ handled' = TRUE
  /\ UNCHANGED <<mine, other, otherAhead, connected, listener, left, submittedAfterLeft, reported>>

\* The connection closes. A request that is listening acts at once; one that holds no turn yet has
\* nothing of its own to stop.
Disconnect ==
  /\ connected /\ pc # "done"
  /\ connected' = FALSE /\ left' = TRUE
  /\ IF ~listener THEN UNCHANGED <<mine, other, pc, handled>>
     ELSE IF Mode = "detach"
       THEN /\ pc' = (IF pc = "streaming" THEN "done" ELSE pc)
            /\ UNCHANGED <<mine, other, handled>>
       ELSE IF pc = "streaming"
         THEN pc' = "stopping" /\ handled' = TRUE /\ UNCHANGED <<mine, other>>
         ELSE IF Bug = "abortBeforeSubmit"
           THEN /\ mine' = Aborted(mine) /\ other' = Aborted(other)
                /\ UNCHANGED <<pc, handled>>
           ELSE UNCHANGED <<mine, other, pc, handled>>
  /\ UNCHANGED <<otherAhead, listener, submittedAfterLeft, reported>>

\* D2: stopping the turn asks the submission first, so a queued turn leaves the conversation alone.
Withdraw ==
  /\ pc = "stopping"
  /\ IF Bug = "alwaysAbortConversation"
       THEN pc' = "aborting" /\ UNCHANGED mine
       ELSE CASE mine = "queued" -> (mine' = "withdrawn" /\ pc' = "done")
              [] mine = "running" -> (pc' = "aborting" /\ UNCHANGED mine)
              [] OTHER -> (pc' = "done" /\ UNCHANGED mine)
  /\ UNCHANGED <<other, otherAhead, connected, listener, left, handled, submittedAfterLeft, reported>>

\* D3: the turn's run had started, so the conversation is aborted. Its answer to the submission and
\* this step are two calls, and the conversation can move between them.
AbortConversation ==
  /\ pc = "aborting" /\ pc' = "done"
  /\ mine' = Aborted(mine) /\ other' = Aborted(other)
  /\ UNCHANGED <<otherAhead, connected, listener, left, handled, submittedAfterLeft, reported>>

\* A watched view shows the run that is working. The request reports only its own.
Report ==
  /\ pc = "streaming"
  /\ \E whose \in {"mine", "other"} :
       /\ (IF whose = "mine" THEN mine ELSE other) = "running"
       /\ (whose = "mine" \/ Bug = "reportAnyRun")
       /\ whose \notin reported
       /\ reported' = reported \cup {whose}
  /\ UNCHANGED <<mine, other, otherAhead, pc, connected, listener, left, handled, submittedAfterLeft>>

\* The submission settles. A run no view reported is read back from its entries.
StreamEnds ==
  /\ pc = "streaming" /\ mine \in Finished
  /\ pc' = "done"
  /\ reported' = (IF mine = "settled" /\ reported = {} THEN {"mine"} ELSE reported)
  /\ UNCHANGED <<mine, other, otherAhead, connected, listener, left, handled, submittedAfterLeft>>

Next ==
  \/ OtherArrives \/ OtherSettles \/ MineSettles
  \/ Open \/ Arm \/ Commit \/ AfterSubmit \/ Disconnect
  \/ Withdraw \/ AbortConversation \/ Report \/ StreamEnds

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* A request reports its own run and no other.
ownOutputOnly == "other" \notin reported

\* A request that ends with its client still connected and its run finished has reported that run.
finishedRunReadBack == (pc = "done" /\ connected /\ mine = "settled") => "mine" \in reported

\* No turn is submitted for a client that asked a disconnect to stop the run and had already left.
noTurnForAClientThatLeft == ~submittedAfterLeft

\* In abort mode, a request whose client left never finishes without having acted on it.
leftClientIsActedOn == (Mode = "abort" /\ pc = "done" /\ left) => handled

\* A disconnect never stops or withdraws a turn that was in the conversation before this one.
noEarlierTurnStopped == ~(otherAhead /\ other \in {"withdrawn", "stopped"})

\* Witness, expected violated: a turn submitted after this one can go with it (D3). Aborting the
\* conversation is the only way to stop a run that has started, and it takes what is queued behind.
noLaterTurnStopped == ~(~otherAhead /\ other \in {"withdrawn", "stopped"})
=============================================================================
