/**
 * The inbox against its reference model (specs/agents/Inbox.tla): random
 * command sequences drive the real AgentInbox over a Pi-like session, and after
 * every step the inbox is where the model says, each message is in exactly one
 * place, and the agent has read its messages in the order they were sent.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentInbox,
  renderAgentMessage,
  type AgentMessageDelivery,
  type AgentRunMessage,
  type InboxWait,
  type InboxPhase,
} from "../src/child/messages.js";
import { assertProperty, PROPERTY_TIMEOUT } from "./helpers/properties.js";

interface Model {
  phase: InboxPhase;
  held: number[];
  next: number;
  /** A run is going; between the session coming up and its first turn, none is. */
  running: boolean;
  /** Closed by its loop finishing, so a parent's message can resume it. */
  finished?: boolean;
  /** Waits open at once: several when the agent's tool calls run in parallel. */
  openWaits?: number;
}

/** The inbox, a Pi-like session (a queue read between model calls), and what happened. */
class Real {
  readonly queue: AgentRunMessage[] = [];
  readonly read: number[] = [];
  // What the first prompt carries, from `started`, until that turn opens.
  opening: AgentRunMessage[] = [];
  readonly dropped: number[] = [];
  readonly accepted: number[] = [];
  readonly inbox = new AgentInbox(
    async (batch) => {
      this.queue.push(...batch);
    },
    { phase: "starting" },
  );
  step = 0;
  readAfterClose = false;
  // The batch's waits in call order; Pi reads their results together once all have ended.
  readonly waits: Array<{ wait: InboxWait; result?: AgentRunMessage[] }> = [];

  constructor() {
    this.inbox.attach({
      unread: () => this.queue.length > 0,
      takeBack: () => this.queue.splice(0).map(renderAgentMessage),
    });
  }

  startWait(signal?: AbortSignal): InboxWait {
    const wait = this.inbox.waitStarted(signal);
    this.waits.push({ wait });
    return wait;
  }

  /** End the oldest or newest open wait; the last to end makes Pi read the batch's results. */
  async endWait(newest: boolean): Promise<void> {
    const open = this.waits.filter((entry) => !entry.result);
    const entry = newest ? open.at(-1)! : open[0]!;
    entry.result = await entry.wait.end();
    if (this.waits.every((one) => one.result))
      this.see(this.waits.splice(0).flatMap((one) => one.result!));
  }

  /** Results ended but not yet read. */
  pendingResults(): number[] {
    return this.waits.flatMap((entry) => (entry.result ?? []).map(id));
  }

  see(messages: readonly AgentRunMessage[]) {
    if (messages.length > 0 && this.inbox.state === "closed")
      this.readAfterClose = true;
    this.read.push(...messages.map(id));
  }
}

// The inbox numbers what it accepts from 1, as the model numbers its sends from 0; texts may repeat.
const id = (message: AgentRunMessage) => message.id! - 1;
const message = (
  n: number,
  deliver: AgentMessageDelivery,
  same: boolean,
): AgentRunMessage => ({
  from: "b",
  fromId: "agent-run-2",
  text: same ? "the same again" : String(n),
  deliver,
});

interface Run {
  step: number;
  readonly read: number[];
  readonly queue: AgentRunMessage[];
  readonly accepted: number[];
}

/**
 * Steps that check, after each runs, what must hold after every step: send
 * order, each message in exactly one place, and the model's own checks. The
 * first that breaks names the step.
 */
function stepsOf<M extends { held: number[] }, R extends Run>(
  checks: (m: M, r: R, fail: (what: string) => never) => void,
  elsewhere: (r: R) => number[] = () => [],
) {
  return (
    label: string,
    check: (m: M) => boolean,
    run: (m: M, r: R) => Promise<void>,
  ): fc.AsyncCommand<M, R> => ({
    check,
    async run(m, r) {
      r.step += 1;
      await run(m, r);
      const fail = (what: string): never => {
        throw new Error(
          `step ${r.step} (${label}) broke ${what}: read [${r.read}], queued [${r.queue.map(id)}], held [${m.held}]`,
        );
      };
      checks(m, r, fail);
      if (r.read.some((n, i) => i > 0 && r.read[i - 1]! >= n))
        fail("send order");
      const places = [
        ...r.read,
        ...r.queue.map(id),
        ...elsewhere(r),
        ...m.held,
      ];
      for (const n of r.accepted)
        if (places.filter((p) => p === n).length !== 1)
          fail(`exactly once for message ${n}`);
    },
    toString: () => label,
  });
}

/** Repeated, to weight a step in the generator. */
const weighted = <T>(arbitrary: fc.Arbitrary<T>, times: number) =>
  Array.from({ length: times }, () => arbitrary);

const command = stepsOf<Model, Real>(
  (m, r, fail) => {
    if (r.inbox.state !== m.phase)
      fail(`the phase: inbox ${r.inbox.state}, model ${m.phase}`);
    if (r.readAfterClose) fail("nothing read by a closed run");
    // What the inbox holds is whatever was accepted and is nowhere else; which wait holds it is its own.
    const elsewhere = new Set([
      ...r.read,
      ...r.queue.map(id),
      ...r.opening.map(id),
      ...r.dropped,
      ...r.pendingResults(),
    ]);
    m.held = r.accepted.filter((n) => !elsewhere.has(n));
    if (r.inbox.holding() !== m.held.length)
      fail(`what is held: inbox ${r.inbox.holding()}, model ${m.held.length}`);
  },
  (r) => [...r.opening.map(id), ...r.dropped, ...r.pendingResults()],
);

const send = (kind: AgentMessageDelivery, same = false) =>
  command(
    `send ${kind}${same ? " (same text)" : ""}`,
    () => true,
    async (m, r) => {
      const n = m.next++;
      const refused = m.phase === "closed";
      if (!refused) r.accepted.push(n);
      await r.inbox.deliver(message(n, kind, same)).catch((error: unknown) => {
        if (!refused) throw error;
      });
      if (refused) return;
      if (m.phase === "busy" && kind === "steer") m.held = [];
      else m.held.push(n);
    },
  );

const sessionUp = command(
  "session up",
  (m) => m.phase === "starting",
  async (m, r) => {
    // The first prompt carries what was held; its turn opens later.
    r.opening = await r.inbox.started();
    m.phase = "busy";
    m.held = [];
    m.running = false;
  },
);

// The first turn opens: the run reads its prompt, what turnStarted adds, then its queue.
const firstTurn = command(
  "first turn opens",
  (m) => m.phase === "busy" && !m.running,
  async (m, r) => {
    const more = await r.inbox.turnStarted();
    r.see([...r.opening, ...more]);
    r.opening = [];
    r.see(r.queue.splice(0));
    m.held = [];
    m.running = true;
  },
);

const modelCall = command(
  "model call",
  (m) => m.phase === "busy" && m.running,
  async (_m, r) => {
    r.see(r.queue.splice(0));
  },
);

const waitStarted = command(
  "wait starts",
  (m) =>
    (m.phase === "busy" && m.running) ||
    (m.phase === "waiting" && (m.openWaits ?? 0) === 1 && m.running),
  async (m, r) => {
    r.startWait();
    m.openWaits = (m.openWaits ?? 0) + 1;
    m.phase = "waiting";
  },
);

// A wait whose signal has already aborted ends at once, with what is held.
// The child's loop waits on its runs between turns; a message held already must end that wait at once.
const loopWait = command(
  "loop wait",
  (m) => m.phase === "idle",
  async (m, r) => {
    let woke = false;
    void r.startWait().arrived.then(() => (woke = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (m.held.length > 0 && !woke)
      throw new Error(
        `step ${r.step} (loop wait) broke a wait ending at once on held messages: held [${m.held}]`,
      );
    await r.endWait(false);
  },
);

const abortedWait = command(
  "aborted wait",
  (m) => m.phase === "busy" && m.running,
  async (_m, r) => {
    await r.startWait(AbortSignal.abort()).arrived;
    await r.endWait(false);
  },
);

const waitEnded = (newest: boolean) =>
  command(
    newest ? "newest wait ends" : "wait ends",
    (m) => m.phase === "waiting" && m.running,
    async (m, r) => {
      await r.endWait(newest);
      m.openWaits = (m.openWaits ?? 1) - 1;
      if (m.openWaits === 0) m.phase = "busy";
    },
  );

const turnEnded = command(
  "turn ends",
  (m) => m.phase === "busy" && m.running,
  async (m, r) => {
    const back = r.queue.map(id);
    await r.inbox.turnEnded();
    m.held = [...back, ...m.held];
    m.phase = "idle";
    m.running = false;
  },
);

const turnStarted = command(
  "turn starts",
  (m) => m.phase === "idle",
  async (m, r) => {
    r.see(await r.inbox.turnStarted());
    m.running = true;
    r.see(r.queue.splice(0));
    m.phase = "busy";
    m.held = [];
  },
);

const finish = command(
  "finish",
  (m) => m.phase === "idle",
  async (m, r) => {
    const late = await r.inbox.finish();
    if (late.length === 0) {
      m.phase = "closed";
      m.finished = true;
      return;
    }
    // The loop prompts with them; that turn starts.
    r.see(late);
    m.held = [];
    await r.inbox.turnStarted();
    m.phase = "busy";
  },
);

// A parent's message resumes a finished run, which waits for a session slot before its turn.
const resume = command(
  "resume scheduled",
  (m) => m.phase === "closed" && m.finished === true,
  async (m, r) => {
    await (r.inbox as { resume?: () => Promise<void> }).resume?.();
    m.phase = "idle";
    m.finished = false;
  },
);

const close = command(
  "close",
  (m) => m.phase !== "closed",
  async (m, r) => {
    r.dropped.push(
      ...(await r.inbox.close()).map(id),
      ...r.queue.splice(0).map(id),
    );
    m.held = [];
    m.phase = "closed";
    m.finished = false;
  },
);

const commands = fc.commands(
  [
    ...weighted(fc.constantFrom(send("steer"), send("followUp")), 2),
    fc.constantFrom(send("steer", true), send("followUp", true)),
    fc.constant(sessionUp),
    ...weighted(fc.constant(firstTurn), 2),
    fc.constant(modelCall),
    fc.constant(waitStarted),
    fc.constant(waitEnded(false)),
    fc.constant(waitEnded(true)),
    fc.constant(abortedWait),
    ...weighted(fc.constant(loopWait), 3),
    ...weighted(fc.constant(turnEnded), 3),
    fc.constant(turnStarted),
    ...weighted(fc.constant(finish), 2),
    ...weighted(fc.constant(resume), 2),
    fc.constant(close),
  ],
  { maxCommands: 40 },
);

/**
 * Root: its turns are Pi's own, read from isIdle; Pi reads what is queued before it
 * settles (A5), and root's idle delivery flushes what is held. It never closes.
 */
interface RootModel {
  held: number[];
  next: number;
  piIdle: boolean;
}

class RootReal {
  readonly queue: AgentRunMessage[] = [];
  readonly read: number[] = [];
  readonly accepted: number[] = [];
  piIdle = true;
  step = 0;
  readonly inbox = new AgentInbox(
    async (batch) => {
      // An idle root's sendMessage starts a run; a streaming one queues.
      this.piIdle = false;
      this.queue.push(...batch);
    },
    { phase: "idle", canStartTurn: () => this.piIdle },
  );
}

const rootCommand = stepsOf<RootModel, RootReal>((m, r, fail) => {
  if (r.inbox.needsTurn() !== m.held.length > 0) fail("what is held");
  if (r.piIdle && r.queue.length > 0) fail("nothing stranded");
});

const rootSend = (kind: AgentMessageDelivery, same = false) =>
  rootCommand(
    `send ${kind}${same ? " (same text)" : ""}`,
    () => true,
    async (m, r) => {
      const n = m.next++;
      r.accepted.push(n);
      if (m.piIdle) {
        // An idle root starts a turn with it, and with anything held before it.
        m.held = [];
        m.piIdle = false;
      } else if (kind === "steer") m.held = [];
      else m.held.push(n);
      await r.inbox.deliver(message(n, kind, same));
    },
  );

const userTurn = rootCommand(
  "user turn",
  (m) => m.piIdle,
  async (m, r) => {
    r.piIdle = false;
    m.piIdle = false;
  },
);

/** Pi reads its queue, announcing each message as it does (message_end). */
function piReads(r: RootReal) {
  for (const read of r.queue.splice(0)) {
    r.read.push(id(read));
    r.inbox.read(read);
  }
}

const rootModelCall = rootCommand(
  "model call",
  (m) => !m.piIdle,
  async (_m, r) => {
    piReads(r);
  },
);

const rootWait = rootCommand(
  "wait",
  (m) => !m.piIdle,
  async (m, r) => {
    const wait = r.inbox.waitStarted();
    r.read.push(...(await wait.end()).map(id));
    m.held = [];
  },
);

// Pi settles only once its queue is read: anything queued by agent_end gets a fresh run.
const settles = rootCommand(
  "pi settles",
  (m) => !m.piIdle,
  async (m, r) => {
    piReads(r);
    r.piIdle = true;
    m.piIdle = true;
  },
);

const flush = rootCommand(
  "flush",
  (m) => m.piIdle,
  async (m, r) => {
    await r.inbox.flush();
    if (m.held.length > 0) {
      m.held = [];
      m.piIdle = false;
    }
  },
);

const rootCommands = fc.commands(
  [
    fc.constantFrom(rootSend("steer"), rootSend("followUp")),
    fc.constantFrom(rootSend("steer", true), rootSend("followUp", true)),
    fc.constant(userTurn),
    fc.constant(rootModelCall),
    fc.constant(rootWait),
    ...weighted(fc.constant(settles), 2),
    ...weighted(fc.constant(flush), 2),
  ],
  { maxCommands: 20 },
);

describe("an inbox against its model", () => {
  it(
    "keeps every message once and in send order, whatever happens in between",
    async () => {
      await assertProperty(
        "inbox-model",
        // Runs start before the session is up, between it coming up and its first turn, or in that turn,
        // so the steps after each get the length.
        fc.asyncProperty(
          fc.constantFrom("starting", "opening", "running"),
          commands,
          async (start, cmds) => {
            await fc.asyncModelRun(() => {
              const real = new Real();
              if (start !== "starting") void real.inbox.started();
              return {
                model: {
                  phase: (start === "starting"
                    ? "starting"
                    : "busy") as InboxPhase,
                  held: [],
                  next: 0,
                  running: start === "running",
                },
                real,
              };
            }, cmds);
          },
        ),
      );
    },
    PROPERTY_TIMEOUT,
  );

  it(
    "keeps root's messages once and in send order, and delivers what it holds once root is idle",
    async () => {
      await assertProperty(
        "root-inbox-model",
        fc.asyncProperty(rootCommands, async (cmds) => {
          await fc.asyncModelRun(
            () => ({
              model: { held: [], next: 0, piIdle: true },
              real: new RootReal(),
            }),
            cmds,
          );
        }),
      );
    },
    PROPERTY_TIMEOUT,
  );

  it("generates sequences whose steps run from the states they need", () => {
    // Each step's precondition reads the model alone, so a step that runs is possible from
    // where the model is; and the generator must reach every step, not filter them all away.
    const ran = new Set<string>();
    fc.assert(
      fc.property(commands, (cmds) => {
        const m: Model = {
          phase: "starting",
          held: [],
          next: 0,
          running: false,
        };
        for (const cmd of cmds) {
          if (!cmd.check(m)) continue;
          ran.add(cmd.toString());
          const before = m.phase;
          // Advance the model the way each step's run does, without a real inbox.
          const next: Record<string, InboxPhase> = {
            "session up": "busy",
            "wait starts": "waiting",
            "wait ends": "busy",
            "newest wait ends": "busy",
            "turn ends": "idle",
            "turn starts": "busy",
            close: "closed",
          };
          if (cmd.toString() === "finish") {
            m.phase = "closed";
            m.finished = true;
          } else if (cmd.toString() === "resume scheduled") {
            m.phase = "idle";
            m.finished = false;
          } else if (cmd.toString() !== "resume scheduled")
            m.phase = next[cmd.toString()] ?? before;
          const label = cmd.toString();
          if (label === "first turn opens" || label === "turn starts")
            m.running = true;
          if (label === "session up" || label === "turn ends")
            m.running = false;
        }
      }),
      { numRuns: 6000, seed: 3 },
    );
    expect([...ran].sort()).toEqual(
      [
        "aborted wait",
        "loop wait",
        "close",
        "finish",
        "model call",
        "send followUp",
        "send steer",
        "send steer (same text)",
        "send followUp (same text)",
        "resume scheduled",
        "session up",
        "first turn opens",
        "turn ends",
        "turn starts",
        "wait ends",
        "newest wait ends",
        "wait starts",
      ].sort(),
    );
  });
});
