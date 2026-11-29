----------------------------- MODULE InboxToday -----------------------------
\* AgentInbox as it was (src/child/messages.ts at #603's head) and the code that drives it:
\* deliver and flush run one at a time on a promise chain; take, restore, started and next
\* change the inbox at once. A child counts as busy always; root as busy while Pi streams.
\* The model the counterexamples in README.md were found against; Inbox.tla is the fix.
EXTENDS Pi, Integers

Deliver(m) == [op |-> "Deliver", msg |-> m]
Flush == [op |-> "Flush", msg |-> [id |-> -1, kind |-> "None"]]

\* waiter: a pending next(). got: what it was resolved with. late: what a wait took but did
\* not report, until its finally restores it.
Fresh == [starting |-> TRUE, held |-> <<>>, waiting |-> FALSE, resolved |-> FALSE, got |-> <<>>,
          finalizing |-> FALSE, late |-> <<>>, chain |-> <<>>]

\* What deliverNow decides for one message: hold it, give it to the waiter, or hand it and
\* everything held to the session, all as its kind.
DeliverNow(ib, m, busy) ==
  IF ib.starting THEN [inbox |-> [ib EXCEPT !.held = Append(@, m)], hand |-> <<>>]
  ELSE IF ib.waiting /\ ~ib.resolved
  THEN [inbox |-> [ib EXCEPT !.resolved = TRUE, !.got = Append(ib.held, m), !.held = <<>>], hand |-> <<>>]
  ELSE IF m.kind = "FollowUp" /\ busy
  THEN [inbox |-> [ib EXCEPT !.held = Append(@, m)], hand |-> <<>>]
  ELSE [inbox |-> [ib EXCEPT !.held = <<>>],
        hand |-> Append([j \in 1..Len(ib.held) |-> [ib.held[j] EXCEPT !.kind = m.kind]], m)]

FlushHeld(ib) == [inbox |-> [ib EXCEPT !.held = <<>>], hand |-> ib.held]
=============================================================================
