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
    `<agent_message from="${message.from}" id="${message.fromId}">`,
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

/**
 * One agent's incoming messages, kept in send order. A message to an agent in
 * a wait ends it with every held message before it. With none waiting, a steer
 * goes to the agent's session now; a follow-up to a busy agent is held until
 * its next wait ends or its turn does, so it cannot land after a message sent
 * later.
 */
export class AgentInbox {
  private readonly held: AgentRunMessage[] = [];
  private readonly waiters: Array<(messages: AgentRunMessage[]) => void> = [];
  private readonly send: (message: AgentRunMessage) => Promise<void>;
  private readonly busy: () => boolean;
  private starting = false;
  // Deliveries run one at a time, so a later sender never overtakes an earlier one mid-send.
  private delivering: Promise<void> = Promise.resolve();

  /**
   * `send` hands one message to the agent's session; `busy` says whether it is
   * mid-turn, where a follow-up handed over now would land late.
   */
  constructor(
    send: (message: AgentRunMessage) => Promise<void>,
    busy: () => boolean = () => true,
  ) {
    this.send = send;
    this.busy = busy;
  }

  /** Hold every message until `started`: the agent's session is not there yet to take one. */
  holdUntilStarted(): void {
    this.starting = true;
  }

  /** The agent's session is up: the messages held until now, in send order, for its first prompt. */
  started(): AgentRunMessage[] {
    this.starting = false;
    return this.take();
  }

  /** Give the oldest wait every held message and this one, else send or hold it, in send order. */
  deliver(message: AgentRunMessage): Promise<void> {
    const delivered = this.delivering.then(() => this.deliverNow(message));
    this.delivering = delivered.catch(() => {});
    return delivered;
  }

  private async deliverNow(message: AgentRunMessage): Promise<void> {
    if (this.starting) {
      this.held.push(message);
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter([...this.take(), message]);
      return;
    }
    if (message.deliver === "followUp" && this.busy()) {
      this.held.push(message);
      return;
    }
    // Older held follow-ups go first, as this one is delivered, so none lands after it.
    for (const held of this.take())
      await this.send({ ...held, deliver: message.deliver });
    await this.send(message);
  }

  /**
   * Put back messages a wait took but did not report, because what it waited on
   * settled first: they are held again, ahead of anything held since.
   */
  restore(messages: readonly AgentRunMessage[]): void {
    this.held.unshift(...messages);
  }

  /** Whether messages are held for the end of the agent's turn. */
  hasHeld(): boolean {
    return this.held.length > 0;
  }

  /** The held messages, in send order, removed from the inbox. */
  take(): AgentRunMessage[] {
    return this.held.splice(0);
  }

  /** Send the held messages to the agent's session, at the end of its turn, in turn with deliveries. */
  flush(): Promise<void> {
    const flushed = this.delivering.then(async () => {
      for (const message of this.take()) await this.send(message);
    });
    this.delivering = flushed.catch(() => {});
    return flushed;
  }

  /**
   * The messages delivered while this is pending, held ones first, or
   * `undefined` once `signal` aborts. Held follow-ups alone don't end it: the
   * wait they ride on is the agent's current work. Stop listening by aborting.
   */
  next(signal: AbortSignal): Promise<AgentRunMessage[] | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const take = (messages: AgentRunMessage[]) => {
        signal.removeEventListener("abort", stop);
        resolve(messages);
      };
      const stop = () => {
        const index = this.waiters.indexOf(take);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(undefined);
      };
      this.waiters.push(take);
      signal.addEventListener("abort", stop, { once: true });
    });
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

  /** Set the agent `id`'s own status note; it reaches no other agent. */
  setStatus(id: string, note: AgentStatusNote): void {
    this.byId.get(id)?.setStatus?.(note);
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
    async execute(_callId, rawParams) {
      const params = rawParams as SendMessageArguments;
      try {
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
