/**
 * Messages between the agents of one Pi session: the root agent and the runs
 * it started, at every depth. A run sends one with `send_message`, naming its
 * recipient as `root` or another run's name (its label) or id, as Claude
 * Code's teammates use `SendMessage`.
 *
 * A message reaches an agent that is waiting on its runs at once, whichever
 * run it waits on: Pi delivers a steer only after the current tool call ends,
 * and an `agent` wait blocks until its run settles, so a steer to a waiting
 * agent would never arrive. Otherwise it is steered into the agent's turn, or
 * starts one.
 */

import {
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { SendMessageArguments } from "./arguments.js";
import { SEND_MESSAGE_ARGUMENTS } from "./arguments.generated.js";

/** Pi custom message type of a message delivered to the root agent. */
export const AGENT_RUN_MESSAGE_TYPE = "agent_run_message";

/** The name the root agent is addressed by. */
export const ROOT_AGENT = "root";

/** A message one agent sent another. */
export interface AgentRunMessage {
  /** The sender's name: its run label, or `root`. */
  from: string;
  /** The sender's run id, `root` for the root agent. */
  fromId: string;
  text: string;
  /**
   * How it reaches an agent that is not waiting: `steer`, before its next
   * model call, or `followUp`, once it finishes its current work. A wait in
   * progress takes either at once.
   */
  deliver: AgentMessageDelivery;
  /** Its place in the recipient's inbox, set when the inbox accepts it: what tells two equal texts apart. */
  id?: number;
}

/** The ways a message can reach an agent that is not waiting. */
export type AgentMessageDelivery = "steer" | "followUp";

/**
 * A run's own progress note, from `send_message` with `deliver: "status"`: shown
 * on its line for the person, never to an agent. `usage` is the running total
 * of work it ran elsewhere, such as cloud trials, apart from its own model calls.
 */
export interface AgentStatusNote {
  text: string;
  usage?: ReportedUsage;
}

/** Usage a run reports for work it ran elsewhere; each report replaces the last. */
export interface ReportedUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

/** The model-facing text of a delivered message. */
export function renderAgentMessage(message: AgentRunMessage): string {
  return [
    `<agent_message from="${message.from}" id="${message.fromId}"${message.id === undefined ? "" : ` n="${message.id}"`}>`,
    message.text,
    "</agent_message>",
  ].join("\n");
}

/** Several messages, in the order they were sent. */
export function renderAgentMessages(
  messages: readonly AgentRunMessage[],
): string {
  return messages.map(renderAgentMessage).join("\n\n");
}

/** Where an inbox hands messages: the agent's session. */
export type InboxSend = (
  messages: readonly AgentRunMessage[],
  deliver: AgentMessageDelivery,
) => Promise<void>;

/** What an inbox can see of its session's own queue. */
export interface InboxSessionQueue {
  /** Whether the session holds messages it was handed and has not read. */
  unread(): boolean;
  /** Empty the session's queue, returning the texts it held unread; absent where it cannot. */
  takeBack?(): readonly string[];
}

/** One kind for messages handed together, so Pi keeps them in order: a steer among them makes all steers. */
function kindOf(messages: readonly AgentRunMessage[]): AgentMessageDelivery {
  return messages.some((message) => message.deliver === "steer")
    ? "steer"
    : "followUp";
}

/** A wait in progress on an inbox. */
export interface InboxWait {
  /** Resolves when a message comes for this wait, or its signal aborts. */
  arrived: Promise<void>;
  /**
   * End the wait: its result, in send order. With `keep`, the wait failed: what it
   * took stays in the inbox, put back in the same command, so nothing overtakes it.
   */
  end(options?: { keep?: boolean }): Promise<AgentRunMessage[]>;
}

interface OpenWait {
  got: AgentRunMessage[];
  woken: boolean;
  resolve: () => void;
  /** Its place among the waits of one batch of tool calls. */
  call: number;
}

/** Where an agent is, as its inbox sees it. */
export type InboxPhase = "starting" | "idle" | "busy" | "waiting" | "closed";

/**
 * One agent's incoming messages: the only way a message reaches its session.
 * Every operation is a command applied in arrival order, so messages reach the
 * agent in the order they were sent. Modelled in specs/agents/Inbox.tla.
 *
 * - starting: held, and given with the first prompt.
 * - waiting: held, and the wait ends with them.
 * - busy: a steer goes to the session now, behind what is held; a follow-up is held.
 * - idle: held for the turn its owner starts (`onHeld` says one is due).
 * - closed: refused.
 */
export class AgentInbox {
  private phase: InboxPhase;
  private beforeWait: InboxPhase = "busy";
  private readonly held: AgentRunMessage[] = [];
  // Handed to the session and perhaps not read yet, to match what `takeBack` returns.
  private handed: AgentRunMessage[] = [];
  // Closed by `finish`, which a resumed run reopens; `close` is for good.
  private finished = false;
  private queue: Promise<unknown> = Promise.resolve();
  private accepted = 0;
  // The waits in progress, oldest first: several when the agent's tools run in parallel.
  private readonly waits: OpenWait[] = [];
  // Waits started since the agent last had none open: Pi returns their results in this order.
  private calls = 0;
  // A wait in this batch put what it took back among what is held.
  private requeued = false;
  private session: InboxSessionQueue | undefined;
  private readonly send: InboxSend;
  private readonly onHeld: (() => void) | undefined;
  private readonly canStartTurn: (() => boolean) | undefined;

  /**
   * `onHeld`: an idle agent holds a message; its owner should start a turn.
   * `canStartTurn`: whether the session is idle, for an agent whose turns the inbox
   * follows from its session rather than being told (root), and may start itself.
   */
  constructor(
    send: InboxSend,
    options: {
      phase?: "starting" | "idle" | "busy";
      onHeld?: () => void;
      canStartTurn?: () => boolean;
    } = {},
  ) {
    this.send = send;
    this.phase = options.phase ?? "busy";
    this.onHeld = options.onHeld;
    this.canStartTurn = options.canStartTurn;
  }

  /** Where the agent is. */
  get state(): InboxPhase {
    return this.phase;
  }

  /** The session read a message it was handed (root: Pi's `message_end` for it). */
  read(message: AgentRunMessage): void {
    const index = this.handed.findIndex((handed) => handed.id === message.id);
    if (index >= 0) this.handed.splice(index, 1);
  }

  // Without a view of the session's queue, what was handed and not yet reported read.
  private unread(): boolean {
    return this.session ? this.session.unread() : this.handed.length > 0;
  }

  /** Let the inbox see the session's queue once the session exists. */
  attach(session: InboxSessionQueue): void {
    this.session = session;
  }

  // Root's turns are Pi's own: idle when Pi is, which also covers a turn started unseen.
  private followSession(): void {
    if (!this.canStartTurn) return;
    if (this.phase === "idle" || this.phase === "busy")
      this.phase = this.canStartTurn() ? "idle" : "busy";
  }

  private command<T>(apply: () => T | Promise<T>): Promise<T> {
    const applied = this.queue.then(apply);
    this.queue = applied.catch(() => {});
    return applied;
  }

  private take(): AgentRunMessage[] {
    return this.held.splice(0);
  }

  // Back among what is held, every message in the order the inbox accepted it.
  private hold(messages: readonly AgentRunMessage[]): void {
    this.held.push(...messages);
    this.held.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  }

  private async hand(
    messages: readonly AgentRunMessage[],
    deliver: AgentMessageDelivery,
  ): Promise<void> {
    if (messages.length === 0) return;
    this.handed.push(...messages);
    await this.send(
      messages.map((message) => ({ ...message, deliver })),
      deliver,
    );
  }

  /** Accept a message; refused once the agent is closed. */
  deliver(sent: AgentRunMessage): Promise<void> {
    const message = { ...sent, id: ++this.accepted };
    return this.command(async () => {
      this.followSession();
      switch (this.phase) {
        case "closed":
          throw new Error(
            `${message.from}'s message was not delivered: the run has closed.`,
          );
        case "busy":
          if (message.deliver === "steer") {
            await this.hand([...this.take(), message], "steer");
            return;
          }
          this.held.push(message);
          return;
        case "waiting": {
          this.held.push(message);
          // The oldest wait not yet woken ends with it, and with what was held before it.
          const wait = this.waits.find((open) => !open.woken);
          if (wait) {
            wait.got = this.take();
            wait.woken = true;
            wait.resolve();
          }
          return;
        }
        case "idle":
          this.held.push(message);
          if (this.canStartTurn) {
            this.phase = "busy";
            const held = this.take();
            await this.hand(held, kindOf(held));
            return;
          }
          this.onHeld?.();
          return;
        case "starting":
          this.held.push(message);
      }
    });
  }

  /** The session is up and its first turn starts: what is held, for its prompt. */
  started(): Promise<AgentRunMessage[]> {
    return this.command(() => {
      if (this.phase === "starting") this.phase = "busy";
      return this.take();
    });
  }

  /**
   * A turn starts: what is held opens it, behind what the session was handed
   * and has not read, which it takes back so the prompt keeps send order.
   */
  turnStarted(): Promise<AgentRunMessage[]> {
    return this.command(() => {
      if (this.phase === "closed" && !this.finished) return [];
      this.phase = "busy";
      this.finished = false;
      return [...this.takeBackUnread(), ...this.take()];
    });
  }

  // What the session holds unread, taken out of its queue, in the order it was handed.
  private takeBackUnread(): AgentRunMessage[] {
    const back = this.session?.takeBack?.();
    if (!back) return [];
    const unread = this.handed.filter((message) =>
      back.includes(renderAgentMessage(message)),
    );
    this.handed = [];
    return unread;
  }

  /**
   * The turn is over. What the session was handed and did not read is taken back
   * among what is held, in send order; returns what is held, for the turn the owner starts next.
   * `unsent` is what the turn opened with but never prompted, as when it stopped first.
   */
  turnEnded(
    unsent: readonly AgentRunMessage[] = [],
  ): Promise<AgentRunMessage[]> {
    return this.command(() => {
      if (this.phase === "closed") return [];
      this.phase = "idle";
      // A steer handed after the turn opened is newer than what it opened with.
      this.hold([
        ...this.takeBackUnread().map((message) => ({
          ...message,
          deliver: "followUp" as const,
        })),
        ...unsent,
      ]);
      this.handed = [];
      const held = [...this.held];
      if (held.length > 0) this.onHeld?.();
      return held;
    });
  }

  /** Root's idle delivery: once its session is idle, start a turn for what is held. */
  flush(): Promise<void> {
    return this.command(async () => {
      this.followSession();
      if (this.phase !== "idle") return;
      const held = this.take();
      if (held.length === 0) return;
      this.phase = "busy";
      await this.hand(held, kindOf(held));
    });
  }

  /**
   * A wait starts. `arrived` resolves when a message comes for it, or once
   * `signal` aborts; the wait ends only through its own `end`.
   */
  waitStarted(signal?: AbortSignal): InboxWait {
    const wait: OpenWait = {
      got: [],
      woken: false,
      resolve: () => {},
      call: 0,
    };
    const arrived = new Promise<void>((resolve) => {
      wait.resolve = resolve;
      if (signal?.aborted) return resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    // Registered even when `signal` has aborted, so the wait still ends with what is held.
    void this.command(() => {
      if (this.phase === "closed") return wait.resolve();
      if (this.waits.length === 0) {
        this.beforeWait = this.phase;
        this.calls = 0;
      }
      this.phase = "waiting";
      wait.call = ++this.calls;
      this.waits.push(wait);
      // Between turns, what is held is what the agent waits for; in a turn, held follow-ups wait for its end.
      if (this.beforeWait === "idle" && this.held.length > 0) {
        wait.got = this.take();
        wait.woken = true;
        wait.resolve();
      }
    });
    return { arrived, end: (options) => this.waitEnded(wait, options?.keep) };
  }

  /**
   * A wait is over, however it ended: its result is what came for it. Pi reads
   * a batch's results in call order, so what is held when the last wait ends
   * joins the newest wait's result, or else follows the batch. When the session
   * still has an older message to read, a result goes to it as steers behind
   * that one instead, and comes back empty.
   */
  private waitEnded(wait: OpenWait, keep = false): Promise<AgentRunMessage[]> {
    return this.command(async () => {
      const index = this.waits.indexOf(wait);
      if (index < 0) return wait.got.splice(0);
      this.waits.splice(index, 1);
      const result = wait.got.splice(0);
      if (keep) {
        this.hold(result);
        if (this.waits.length === 0) this.phase = this.beforeWait;
        return [];
      }
      const last = this.waits.length === 0;
      if (last) this.phase = this.beforeWait;
      // Held messages join the newest wait's result in the order they were accepted.
      if (last && wait.call === this.calls) {
        result.push(...this.take());
        result.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
      }
      const inTurn = this.beforeWait === "busy";
      // Behind an older message the session has not read, a wait reports nothing:
      // what it took goes back among what is held, in the order it was accepted.
      if (inTurn && result.length > 0 && this.unread()) {
        this.hold(result);
        this.requeued = true;
        result.length = 0;
      }
      // After the batch, held steers and requeued results go to the session together, in
      // send order; held follow-ups alone wait for the turn's end.
      if (
        last &&
        inTurn &&
        (this.requeued || this.held.some((m) => m.deliver === "steer"))
      ) {
        this.requeued = false;
        await this.hand(this.take(), "steer");
      }
      return result;
    });
  }

  /**
   * The agent's loop would finish: what is held, to carry on with, or none, and
   * the inbox closes, so nothing is accepted that would never be read.
   */
  finish(): Promise<AgentRunMessage[]> {
    return this.command(() => {
      const held = this.take();
      if (held.length === 0) {
        this.phase = "closed";
        this.finished = true;
      }
      return held;
    });
  }

  /** A finished run is resumed: it holds what arrives until its next turn opens. */
  resume(): Promise<void> {
    return this.command(() => {
      if (this.phase !== "closed" || !this.finished) return;
      this.phase = "idle";
      this.finished = false;
    });
  }

  /** The run closed: nothing more is accepted. Returns what it held, never read. */
  close(): Promise<AgentRunMessage[]> {
    return this.command(() => {
      this.phase = "closed";
      this.finished = false;
      const dropped = this.waits.flatMap((wait) => wait.got.splice(0));
      for (const wait of this.waits.splice(0)) wait.resolve();
      this.handed = [];
      return [...dropped, ...this.take()];
    });
  }

  /** How many messages it holds, its waits' included, none of them handed over yet. */
  holding(): number {
    return (
      this.held.length +
      this.waits.reduce((count, wait) => count + wait.got.length, 0)
    );
  }

  /** Whether messages are held. */
  needsTurn(): boolean {
    return this.held.length > 0;
  }
}

/** An agent that can receive messages. */
export interface AgentMessageRecipient {
  /** Run id, or `root`. */
  id: string;
  /** The name it is addressed by: its run label, or `root`. */
  name?: string;
  inbox: AgentInbox;
  /** Whether it can take a message now: a settled run cannot. */
  accepting(): boolean;
  /** Show the note on this agent's line, in place of the tool it is in. Root has none. */
  setStatus?(note: AgentStatusNote): void;
  /** Mark this agent blocked for `reason`, or no longer blocked with none. Root has none. */
  setBlocked?(reason: string | undefined): void;
  /** Record that this agent's work failed, for `reason`, however its turn ends. Root has none. */
  setFailed?(reason: string): void;
}

// The form of a run id, which a label may not take.
const RUN_ID = /^agent-run-\d+$/;

/** Every agent of a session that can be messaged, by id and by name. */
export class AgentMessageBus {
  private readonly byId = new Map<string, AgentMessageRecipient>();
  private readonly byName = new Map<string, string>();

  /** Whether a live agent already goes by `name`. */
  hasName(name: string): boolean {
    return this.byName.has(name);
  }

  /** Add an agent; a name already in use is refused. Returns its removal. */
  register(recipient: AgentMessageRecipient): () => void {
    if (recipient.name !== undefined && this.byName.has(recipient.name)) {
      throw new Error(
        `An agent named "${recipient.name}" is already running in this session; pick another label.`,
      );
    }
    // A name resolves before an id, so neither may stand for the other's run.
    if (
      recipient.name !== undefined &&
      recipient.name !== recipient.id &&
      (RUN_ID.test(recipient.name) || this.byId.has(recipient.name))
    ) {
      throw new Error(
        `"${recipient.name}" reads as a run id; pick a label that does not.`,
      );
    }
    if (this.byName.has(recipient.id)) {
      throw new Error(
        `A run is labelled "${recipient.id}", which is this run's id; pick another label for it.`,
      );
    }
    this.byId.set(recipient.id, recipient);
    if (recipient.name !== undefined)
      this.byName.set(recipient.name, recipient.id);
    return () => {
      if (this.byId.get(recipient.id) !== recipient) return;
      this.byId.delete(recipient.id);
      if (
        recipient.name !== undefined &&
        this.byName.get(recipient.name) === recipient.id
      )
        this.byName.delete(recipient.name);
    };
  }

  /** The line a run's system prompt carries so it knows how it is addressed. */
  introduce(id: string): string {
    const name = this.byId.get(id)?.name;
    return `Your name is ${name ?? id}${name ? ` (run ${id})` : ""}. Sign messages with your name; send_message's \`to\` is ${ROOT_AGENT} or another run's name.`;
  }

  /** The name a sender signs a message with: its name, else its id. */
  nameOf(id: string): string {
    return this.byId.get(id)?.name ?? id;
  }

  /** Record that the agent `id`'s work failed; it reaches no other agent. */
  setFailed(id: string, reason: string): void {
    const recipient = this.byId.get(id);
    if (!recipient?.setFailed)
      throw new Error("Only a run started by another agent can report failed.");
    recipient.setFailed(reason);
  }

  /** Set the agent `id`'s own status note; it reaches no other agent. */
  setStatus(id: string, note: AgentStatusNote): void {
    this.byId.get(id)?.setStatus?.(note);
  }

  /**
   * The agent `fromId` cannot proceed: it tells `to` why, is marked blocked, and
   * waits on its own inbox, as an `agent` wait does, until a message comes for
   * it or `signal` aborts. Returns what came, in send order.
   */
  async block(
    fromId: string,
    to: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<AgentRunMessage[]> {
    const sender = this.byId.get(fromId);
    if (!sender) throw new Error(`No agent "${fromId}"`);
    // Waiting before telling `to`, so a reply that comes at once is this wait's.
    const wait = sender.inbox.waitStarted(signal);
    sender.setBlocked?.(reason);
    try {
      try {
        await this.send(
          fromId,
          to,
          `blocked: ${reason}\nIt waits for your reply: message it to carry on, or close it.`,
        );
      } catch (error) {
        await wait.end({ keep: true });
        throw error;
      }
      await wait.arrived;
      return await wait.end();
    } finally {
      sender.setBlocked?.(undefined);
    }
  }

  /** Send `text` from the agent `fromId` to `to`, a name or a run id. */
  async send(
    fromId: string,
    to: string,
    text: string,
    deliver: AgentMessageDelivery = "steer",
  ): Promise<string> {
    const recipientId = this.byName.get(to) ?? to;
    const recipient = this.byId.get(recipientId);
    if (!recipient || recipientId === fromId) {
      const others = [...this.byId.values()]
        .filter((agent) => agent.id !== fromId && agent.accepting())
        .map((agent) => agent.name ?? agent.id);
      const reason = recipient
        ? "You cannot message yourself"
        : `No agent "${to}"`;
      throw new Error(
        `${reason}. You can message: ${others.length ? others.join(", ") : "nobody"}.`,
      );
    }
    if (!recipient.accepting()) {
      throw new Error(
        `"${to}" has finished and takes no messages; it was started by its parent, which can resume it.`,
      );
    }
    await recipient.inbox.deliver({
      from: this.nameOf(fromId),
      fromId,
      text,
      deliver,
    });
    return recipient.name ?? recipient.id;
  }
}

/** The `send_message` tool of the agent `senderId`. */
export function createSendMessageTool(
  bus: AgentMessageBus,
  senderId: string,
): ToolDefinition {
  return defineTool({
    name: "send_message",
    label: "Send message",
    description: [
      `Send a message to another agent of this session while you keep working: "${ROOT_AGENT}" is the agent that started this work.`,
      "It arrives at once, even while they wait on you, so use it for what they need to know before you finish: a result that changes their plan, a failure, a question.",
      "Your final answer still reaches them when you finish; don't repeat it here.",
    ].join(" "),
    parameters: SEND_MESSAGE_ARGUMENTS as unknown as TSchema,
    async execute(_callId, rawParams, signal) {
      const params = rawParams as SendMessageArguments;
      try {
        if (params.deliver === "blocked") {
          const replies = await bus.block(
            senderId,
            params.to,
            params.message,
            signal,
          );
          return {
            content: [
              {
                type: "text" as const,
                text: replies.length
                  ? `Replies while you were blocked:\n${renderAgentMessages(replies)}`
                  : "Stopped waiting for a reply.",
              },
            ],
            details: { to: params.to },
          };
        }
        if (params.deliver === "failed") {
          bus.setFailed(senderId, params.message);
          return {
            content: [
              {
                type: "text" as const,
                text: "Recorded: your run reports failed. Finish with your reply as usual.",
              },
            ],
            details: { to: params.to },
          };
        }
        if (params.deliver === "status") {
          bus.setStatus(senderId, {
            text: params.message,
            ...(params.usage
              ? {
                  usage: {
                    input_tokens: params.usage.input,
                    output_tokens: params.usage.output,
                    cost_usd: params.usage.cost,
                  },
                }
              : {}),
          });
          return {
            content: [{ type: "text" as const, text: "Status set." }],
            details: { to: params.to },
          };
        }
        if (params.usage)
          throw new Error(
            'usage goes with deliver "status" only: it reports work you ran elsewhere, on your own line.',
          );
        const to = await bus.send(
          senderId,
          params.to,
          params.message,
          params.deliver,
        );
        return {
          content: [{ type: "text" as const, text: `Sent to ${to}.` }],
          details: { to },
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          details: { to: params.to },
          isError: true,
        };
      }
    },
  });
}
