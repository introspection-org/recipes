// Today's AgentInbox (src/child/messages.ts at #603's head) and the code that drives it:
// deliver and flush run one at a time on a promise chain; take, restore, started and next
// change the inbox at once. A child counts as busy always; root as busy while Pi streams.
// The model the counterexamples in README.md were found against; specs/agents/inbox.qnt is the fix.
module inbox_today {
  import pi.* from "../pi"

  type Op = Deliver(Msg) | Flush

  // `waiter`: a pending `next()`. `got`: what it was resolved with. `late`: what a wait
  // took but did not report, until its `finally` restores it.
  type Inbox = {
    starting: bool,
    held: List[Msg],
    waiting: bool,
    resolved: bool,
    got: List[Msg],
    finalizing: bool,
    late: List[Msg],
    chain: List[Op],
  }

  pure def fresh: Inbox = {
    starting: true, held: List(), waiting: false, resolved: false, got: List(),
    finalizing: false, late: List(), chain: List(),
  }

  // What `deliverNow` decides for one message: hold it, give it to the waiter, or hand
  // it and everything held to the session.
  type Decided = { inbox: Inbox, hand: List[Msg] }

  pure def deliverNow(ib: Inbox, m: Msg, busy: bool): Decided =
    if (ib.starting) { inbox: { ...ib, held: ib.held.append(m) }, hand: List() }
    else if (ib.waiting and not(ib.resolved)) { inbox: { ...ib, resolved: true, got: ib.held.append(m), held: List() }, hand: List() }
    else if (m.kind == FollowUp and busy) { inbox: { ...ib, held: ib.held.append(m) }, hand: List() }
    else { inbox: { ...ib, held: List() }, hand: ib.held.foldl(List(), (l, h) => l.append({ ...h, kind: m.kind })).append(m) }

  pure def flush(ib: Inbox): Decided = { inbox: { ...ib, held: List() }, hand: ib.held }
}
