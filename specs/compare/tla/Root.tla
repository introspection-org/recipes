---------------------------- MODULE Root ----------------------------
\* Root's inbox over Pi's session, cut to what "a wait reports a newer message ahead of an
\* unread steer" needs. Every message is a steer. FIXED switches waitEnded from today's
\* behaviour to inbox.qnt's. A measuring fixture: Quint is the spec people edit.
EXTENDS Naturals, Sequences

CONSTANTS N, FIXED

(* --algorithm root
variables
  streaming = FALSE, inTool = FALSE, steerQ = <<>>,
  held = <<>>, seen = <<>>, nextId = 0;

define
  InOrder == \A i \in 2..Len(seen) : seen[i - 1] < seen[i]
  NotAllRead == Len(seen) < N
end define;

begin
Step:
  while TRUE do
    either \* send
      await nextId < N;
      if streaming /\ ~inTool then steerQ := Append(steerQ, nextId);
      else held := Append(held, nextId);
      end if;
      nextId := nextId + 1;
    or \* turnStarted
      await ~streaming /\ held /= <<>>;
      seen := seen \o held \o steerQ;
      streaming := TRUE;
      inTool := FALSE;
      steerQ := <<>>;
      held := <<>>;
    or \* modelStep
      await streaming /\ ~inTool /\ steerQ /= <<>>;
      seen := seen \o steerQ;
      steerQ := <<>>;
    or \* waitStarted
      await streaming /\ ~inTool;
      inTool := TRUE;
    or \* waitEnded
      await inTool;
      inTool := FALSE;
      if FIXED /\ steerQ /= <<>> then steerQ := steerQ \o held;
      else seen := seen \o held;
      end if;
      held := <<>>;
    or \* runEnded
      await streaming /\ ~inTool /\ steerQ = <<>>;
      streaming := FALSE;
    end either;
  end while;
end algorithm; *)

\* BEGIN TRANSLATION
VARIABLES streaming, inTool, steerQ, held, seen, nextId

(* define statement *)
InOrder == \A i \in 2..Len(seen) : seen[i - 1] < seen[i]
NotAllRead == Len(seen) < N


vars == << streaming, inTool, steerQ, held, seen, nextId >>

Init == (* Global variables *)
        /\ streaming = FALSE
        /\ inTool = FALSE
        /\ steerQ = <<>>
        /\ held = <<>>
        /\ seen = <<>>
        /\ nextId = 0

Next == \/ /\ nextId < N
           /\ IF streaming /\ ~inTool
                 THEN /\ steerQ' = Append(steerQ, nextId)
                      /\ held' = held
                 ELSE /\ held' = Append(held, nextId)
                      /\ UNCHANGED steerQ
           /\ nextId' = nextId + 1
           /\ UNCHANGED <<streaming, inTool, seen>>
        \/ /\ ~streaming /\ held /= <<>>
           /\ seen' = seen \o held \o steerQ
           /\ streaming' = TRUE
           /\ inTool' = FALSE
           /\ steerQ' = <<>>
           /\ held' = <<>>
           /\ UNCHANGED nextId
        \/ /\ streaming /\ ~inTool /\ steerQ /= <<>>
           /\ seen' = seen \o steerQ
           /\ steerQ' = <<>>
           /\ UNCHANGED <<streaming, inTool, held, nextId>>
        \/ /\ streaming /\ ~inTool
           /\ inTool' = TRUE
           /\ UNCHANGED <<streaming, steerQ, held, seen, nextId>>
        \/ /\ inTool
           /\ inTool' = FALSE
           /\ IF FIXED /\ steerQ /= <<>>
                 THEN /\ steerQ' = steerQ \o held
                      /\ seen' = seen
                 ELSE /\ seen' = seen \o held
                      /\ UNCHANGED steerQ
           /\ held' = <<>>
           /\ UNCHANGED <<streaming, nextId>>
        \/ /\ streaming /\ ~inTool /\ steerQ = <<>>
           /\ streaming' = FALSE
           /\ UNCHANGED <<inTool, steerQ, held, seen, nextId>>

Spec == Init /\ [][Next]_vars

\* END TRANSLATION
=============================================================================
