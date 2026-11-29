import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  AGENT_RUN_MESSAGE_TYPE,
  AgentInbox,
  renderAgentMessage,
} from "./messages.js";

/** A run's inbox, handing messages to its runner; it holds them until the session is up. */
export function createRunnerInbox(
  runner: () => {
    steer(text: string): Promise<void>;
    followUp(text: string): Promise<void>;
  },
): AgentInbox {
  return new AgentInbox(
    async (batch, deliver) => {
      for (const message of batch) {
        const text = renderAgentMessage(message);
        if (deliver === "followUp") await runner().followUp(text);
        else await runner().steer(text);
      }
    },
    { phase: "starting" },
  );
}

/** Root's inbox, handing messages to the root session through Pi's sendMessage. */
export interface RootInbox {
  inbox: AgentInbox;
  /** Start a turn for what root holds, once it is idle; see `AgentInbox.flush`. */
  flush(): Promise<void>;
}

export function createRootInbox(deps: {
  /** Pi's API, once the extension is up. */
  api: () => Pick<ExtensionAPI, "sendMessage"> | undefined;
  session: () => Pick<ExtensionContext, "isIdle" | "hasPendingMessages"> | null;
  /** Root's idle-gated delivery. */
  onHeld: () => void;
}): RootInbox {
  const inbox = new AgentInbox(
    async (batch, deliver) => {
      for (const message of batch)
        deps.api()?.sendMessage(
          {
            customType: AGENT_RUN_MESSAGE_TYPE,
            content: renderAgentMessage(message),
            display: true,
            details: message,
          },
          // An idle root starts a turn with it; a streaming one queues it as `deliver` says.
          { triggerTurn: true, deliverAs: deliver },
        );
    },
    {
      phase: "idle",
      onHeld: deps.onHeld,
      canStartTurn: () => deps.session()?.isIdle?.() ?? true,
    },
  );
  inbox.attach({
    unread: () => deps.session()?.hasPendingMessages?.() ?? false,
  });
  return {
    inbox,
    flush: () =>
      // Messages Pi queued as root's turn ended are read first, after this wake.
      inbox.flush(async () => {
        deps.api()?.sendMessage(
          {
            customType: AGENT_RUN_MESSAGE_TYPE,
            content: "Messages sent as your last turn ended follow.",
            display: false,
          },
          { triggerTurn: true },
        );
      }),
  };
}
