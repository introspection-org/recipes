// Pi's session as the environment the agent runtime runs on; Recipes never changes it.
// Each assumption below is read from Pi's source and pinned by test/pi-session-assumptions.test.ts.
module pi {
  type Kind = Steer | FollowUp
  type Msg = { id: int, kind: Kind }

  // A session: whether a run is going, whether it is inside a tool call, whether it is
  // in agent_end's listeners (ending), whether its last check for queued messages has
  // passed (settling: the prompt is about to resolve), and its two queues.
  type Session = {
    streaming: bool,
    inTool: bool,
    ending: bool,
    settling: bool,
    steerQ: List[Msg],
    followQ: List[Msg],
  }

  // What a step of the session made the model read, in order.
  type Read = { session: Session, read: List[Msg] }

  pure def idle: Session = { streaming: false, inTool: false, ending: false, settling: false, steerQ: List(), followQ: List() }

  // A1 steer and followUp queue on the Agent whether or not a run is going; nothing drops them.
  pure def steer(s: Session, ms: List[Msg]): Session = { ...s, steerQ: s.steerQ.concat(ms) }
  pure def followUp(s: Session, ms: List[Msg]): Session = { ...s, followQ: s.followQ.concat(ms) }

  // A2 a run starts with its prompt, then polls the steering queue: queued steers land after the prompt.
  pure def runStart(s: Session, prompt: List[Msg]): Read =
    { session: { ...s, streaming: true, ending: false, settling: false, steerQ: List() }, read: prompt.concat(s.steerQ) }

  // A3 steers land between model calls, never inside a tool call.
  pure def modelStep(s: Session): Read =
    { session: { ...s, steerQ: List() }, read: s.steerQ }

  // A4 with no steer pending, a run that would stop takes its follow-ups and goes on;
  // with none, it emits agent_end.
  pure def wouldStop(s: Session): Read =
    if (s.followQ.length() > 0) { session: { ...s, followQ: List() }, read: s.followQ }
    else { session: { ...s, ending: true }, read: List() }

  // A5 isStreaming stays true through agent_end's listeners. After them AgentSession checks its
  // queues: anything there gets a fresh run; with nothing, the session settles, and what is
  // queued from then on waits for the next prompt.
  pure def endCheck(s: Session): Session =
    if (s.steerQ.length() + s.followQ.length() > 0) { ...s, ending: false }
    else { ...s, ending: false, streaming: false, settling: true }

  pure def runEnded(s: Session): Session = { ...s, streaming: false, ending: false, settling: false }

  // A6 clearQueue empties both queues; what it held was never read.
  pure def clear(s: Session): Session = { ...s, steerQ: List(), followQ: List() }
}
