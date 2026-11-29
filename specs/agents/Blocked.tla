------------------------------ MODULE Blocked ------------------------------
\* A parent's wait on a run that blocks (`send_message` with deliver "blocked"): the run tells
\* its parent why, as a steer to the parent's inbox, is marked blocked, and waits for a reply.
\* The parent may wait on it at any time, again after a wait returned, or reply.
\* Bug "waitOnMessageOnly" is the code before the fix: a wait ends only on a message or the run
\* settling, so a wait started after the parent read the notice never ends.
EXTENDS Naturals

CONSTANTS Blocks, Bug

VARIABLES run, notice, parent, blocks
vars == <<run, notice, parent, blocks>>

Init == run = "working" /\ notice = FALSE /\ parent = "idle" /\ blocks = 0

\* Marking the run blocked wakes a wait that ends on it (the controllers' blocked waiters).
Block ==
  /\ run = "working" /\ blocks < Blocks
  /\ run' = "blocked" /\ notice' = TRUE /\ blocks' = blocks + 1
  /\ parent' = (IF Bug = "none" /\ parent = "waiting" THEN "idle" ELSE parent)

Finish ==
  /\ run = "working" /\ run' = "done"
  /\ parent' = "idle"
  /\ UNCHANGED <<notice, blocks>>

\* A message to a blocked run is its reply: the controller clears blocked as it delivers it.
Reply ==
  /\ parent = "idle" /\ run = "blocked" /\ run' = "working"
  /\ UNCHANGED <<notice, parent, blocks>>

\* A wait on a blocked run returns at once, leaving the parent where it was.
WaitStarted ==
  /\ parent = "idle" /\ run # "done"
  /\ (Bug = "none" => run # "blocked")
  /\ parent' = "waiting"
  /\ UNCHANGED <<run, notice, blocks>>

WaitEndsOnMessage ==
  /\ parent = "waiting" /\ notice
  /\ parent' = "idle" /\ notice' = FALSE
  /\ UNCHANGED <<run, blocks>>

\* An idle parent reads the notice in its own turn.
NoticeRead ==
  /\ parent = "idle" /\ notice /\ notice' = FALSE
  /\ UNCHANGED <<run, parent, blocks>>

Next == Block \/ Finish \/ Reply \/ WaitStarted \/ WaitEndsOnMessage \/ NoticeRead

Spec == Init /\ [][Next]_vars

\* A parent never waits on a blocked run with nothing coming to end the wait.
noWaitOnABlockedRun == ~(parent = "waiting" /\ run = "blocked" /\ ~notice)
=============================================================================
