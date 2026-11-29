// One agent's inbox as an explicit machine: the only way a message reaches its session.
// Every operation is a command applied in arrival order; each returns what to hand the session.
module inbox {
  import pi.* from "./pi"

  type Phase = Starting | Idle | Busy | Waiting | Closed

  // `held`: accepted, not yet handed over. `handed`: given to the session, not yet read.
  // `from`: where a wait started. `woken`: the wait has something to end with.
  type Inbox = { phase: Phase, held: List[Msg], handed: List[Msg], from: Phase, woken: bool }

  // `steer`: hand these to the session as steers now. `prompt`: they open the turn that starts.
  // `result`: a wait's result. `dropped`: never read because the run closed.
  type Out = { inbox: Inbox, refused: bool, steer: List[Msg], prompt: List[Msg], result: List[Msg], dropped: List[Msg] }

  pure def fresh: Inbox = { phase: Starting, held: List(), handed: List(), from: Busy, woken: false }

  pure def outcome(ib: Inbox): Out =
    { inbox: ib, refused: false, steer: List(), prompt: List(), result: List(), dropped: List() }

  pure def onSend(ib: Inbox, m: Msg): Out = match ib.phase {
    | Closed => { ...outcome(ib), refused: true }
    | Busy =>
        if (m.kind == Steer)
          // Held follow-ups go ahead of it, so none lands after a newer message.
          { ...outcome({ ...ib, held: List(), handed: ib.handed.concat(ib.held).append(m) }),
            steer: ib.held.append(m) }
        else outcome({ ...ib, held: ib.held.append(m) })
    | Waiting => outcome({ ...ib, held: ib.held.append(m), woken: true })
    | _ => outcome({ ...ib, held: ib.held.append(m) })
  }

  // The session is up, or a turn starts: what is held opens it.
  pure def onSessionUp(ib: Inbox): Out =
    { ...outcome({ ...ib, phase: Busy, held: List() }), prompt: ib.held }
  pure def onTurnStarted(ib: Inbox): Out =
    { ...outcome({ ...ib, phase: Busy, held: List() }), prompt: ib.held }

  // Between turns, what is held is what the agent waits for; in a turn, held follow-ups wait for its end.
  pure def onWaitStarted(ib: Inbox): Out =
    outcome({ ...ib, phase: Waiting, from: ib.phase, woken: ib.phase == Idle and ib.held.length() > 0 })
  // A wait ends however it ends (its target settled, a message, an abort) with everything held,
  // unless the session still has an older message to read: then they queue behind it.
  pure def onWaitEnded(ib: Inbox): Out =
    if (ib.from == Idle or ib.handed.length() == 0) { ...outcome({ ...ib, phase: ib.from, held: List(), woken: false }), result: ib.held }
    else { ...outcome({ ...ib, phase: Busy, held: List(), handed: ib.handed.concat(ib.held), woken: false }), steer: ib.held }

  // The session read these (Pi announced them).
  pure def onRead(ib: Inbox, ms: List[Msg]): Inbox =
    { ...ib, handed: ib.handed.select(h => not(ms.indices().exists(i => ms[i].id == h.id))) }

  // The turn is over: anything handed over and not read is taken back, ahead of what is held.
  pure def onTurnEnded(ib: Inbox): Out =
    outcome({ ...ib, phase: Idle, held: ib.handed.concat(ib.held), handed: List() })

  pure def onClose(ib: Inbox): Out =
    { ...outcome({ ...ib, phase: Closed, held: List(), handed: List(), woken: false }), dropped: ib.handed.concat(ib.held) }

  pure def hasHeld(ib: Inbox): bool = ib.held.length() > 0
}
