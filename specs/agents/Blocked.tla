------------------------------ MODULE Blocked ------------------------------
\* A parent's wait on a run that blocks (`send_message` with deliver "blocked"): the run tells
\* its parent why, as a steer to the parent's inbox, is marked blocked, and waits for a reply.
\* The parent may wait on it at any time, again after a wait returned, or reply.
\* Bug "waitOnMessageOnly" is the code before the fix: a wait ends only on a message or the run
\* settling, so a wait started after the parent read the notice never ends.
\* A second row of the same batch waits in the session's queue for a slot. Bug "admitAtStartOnly"
\* checks for a blocked row only as the row enters that queue, so a freed slot starts it anyway.
EXTENDS Naturals

CONSTANTS Blocks, Bug

VARIABLES run, notice, parent, blocks, queued, startedWhileBlocked
vars == <<run, notice, parent, blocks, queued, startedWhileBlocked>>

Init == run = "working" /\ notice = FALSE /\ parent = "idle" /\ blocks = 0
  /\ queued = TRUE /\ startedWhileBlocked = FALSE

\* Marking the run blocked wakes a wait that ends on it (the controllers' blocked waiters).
Block ==
  /\ run = "working" /\ blocks < Blocks
  /\ run' = "blocked" /\ notice' = TRUE /\ blocks' = blocks + 1
  /\ parent' = (IF Bug # "waitOnMessageOnly" /\ parent = "waiting" THEN "idle" ELSE parent)
  /\ UNCHANGED <<queued, startedWhileBlocked>>

Finish ==
  /\ run = "working" /\ run' = "done"
  /\ parent' = "idle"
  /\ UNCHANGED <<notice, blocks, queued, startedWhileBlocked>>

\* A message to a blocked run is its reply: the controller clears blocked as it delivers it.
Reply ==
  /\ parent = "idle" /\ run = "blocked" /\ run' = "working"
  /\ UNCHANGED <<notice, parent, blocks, queued, startedWhileBlocked>>

\* A wait on a blocked run returns at once, leaving the parent where it was.
WaitStarted ==
  /\ parent = "idle" /\ run # "done"
  /\ (Bug # "waitOnMessageOnly" => run # "blocked")
  /\ parent' = "waiting"
  /\ UNCHANGED <<run, notice, blocks, queued, startedWhileBlocked>>

WaitEndsOnMessage ==
  /\ parent = "waiting" /\ notice
  /\ parent' = "idle" /\ notice' = FALSE
  /\ UNCHANGED <<run, blocks, queued, startedWhileBlocked>>

\* An idle parent reads the notice in its own turn.
NoticeRead ==
  /\ parent = "idle" /\ notice /\ notice' = FALSE
  /\ UNCHANGED <<run, parent, blocks, queued, startedWhileBlocked>>

\* A slot frees and the queued row is admitted: asked then, it does not start while a row is blocked.
SlotFreed ==
  /\ queued
  /\ (Bug # "admitAtStartOnly" => run # "blocked")
  /\ queued' = FALSE /\ startedWhileBlocked' = (run = "blocked")
  /\ UNCHANGED <<run, notice, parent, blocks>>

Next == Block \/ Finish \/ Reply \/ WaitStarted \/ WaitEndsOnMessage \/ NoticeRead \/ SlotFreed

Spec == Init /\ [][Next]_vars

\* A parent never waits on a blocked run with nothing coming to end the wait.
noWaitOnABlockedRun == ~(parent = "waiting" /\ run = "blocked" /\ ~notice)

\* No row of the batch starts its session while another is blocked.
noRowStartsWhileBlocked == ~startedWhileBlocked
=============================================================================
