-------------------------------- MODULE Pi --------------------------------
\* Pi's session as the environment the agent runtime runs on; Recipes never changes it.
\* Each assumption is read from Pi's source and pinned by test/pi-session-assumptions.test.ts.
EXTENDS Naturals, Sequences

Kinds == {"Steer", "FollowUp"}

\* streaming: a run is going. inTool: it is inside a tool call. ending: it is in agent_end's
\* listeners. settling: its last check for queued messages has passed (the prompt is about to resolve).
IdleSession == [streaming |-> FALSE, inTool |-> FALSE, ending |-> FALSE, settling |-> FALSE,
                steerQ |-> <<>>, followQ |-> <<>>]

\* A1 steer and followUp queue on the Agent whether or not a run is going; nothing drops them.
Steer(s, ms) == [s EXCEPT !.steerQ = @ \o ms]
FollowUp(s, ms) == [s EXCEPT !.followQ = @ \o ms]

\* A2 a run starts with its prompt, then polls the steering queue: queued steers land after the prompt.
\* Each of these returns the session and what the model read, in order.
RunStart(s, prompt) ==
  [session |-> [s EXCEPT !.streaming = TRUE, !.ending = FALSE, !.settling = FALSE, !.steerQ = <<>>],
   read |-> prompt \o s.steerQ]

\* A3 steers land between model calls, never inside a tool call.
ModelStep(s) == [session |-> [s EXCEPT !.steerQ = <<>>], read |-> s.steerQ]

\* A4 with no steer pending, a run that would stop takes its follow-ups and goes on;
\* with none, it emits agent_end.
WouldStop(s) ==
  IF s.followQ # <<>>
  THEN [session |-> [s EXCEPT !.followQ = <<>>], read |-> s.followQ]
  ELSE [session |-> [s EXCEPT !.ending = TRUE], read |-> <<>>]

\* A5 isStreaming stays true through agent_end's listeners. After them AgentSession checks its
\* queues: anything there gets a fresh run; with nothing, the session settles, and what is
\* queued from then on waits for the next prompt.
EndCheck(s) ==
  IF Len(s.steerQ) + Len(s.followQ) > 0
  THEN [s EXCEPT !.ending = FALSE]
  ELSE [s EXCEPT !.ending = FALSE, !.streaming = FALSE, !.settling = TRUE]

RunEnded(s) == [s EXCEPT !.streaming = FALSE, !.ending = FALSE, !.settling = FALSE]

\* A6 clearQueue empties both queues; what it held was never read.
Clear(s) == [s EXCEPT !.steerQ = <<>>, !.followQ = <<>>]
=============================================================================
