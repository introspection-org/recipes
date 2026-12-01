import { EventType, type AGUIEvent } from "@ag-ui/core";

/**
 * A Pi session event, read structurally so one translator serves every Pi
 * version in the peer range and any host that relays the same events.
 */
export type PiSessionEventLike = {
  readonly type: string;
  readonly [key: string]: unknown;
};

type Fields = Record<string, unknown>;

interface ToolCallBlock {
  id: string;
  name: string;
  arguments: unknown;
  partialJson: string;
}

function record(value: unknown): Fields | null {
  return typeof value === "object" && value !== null ? (value as Fields) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function serialize(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

function contentBlocks(message: unknown): Fields[] {
  const content = record(message)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const fields = record(block);
    return fields ? [fields] : [];
  });
}

function messageText(message: unknown): string {
  const content = record(message)?.content;
  if (typeof content === "string") return content;
  return contentBlocks(message)
    .filter((block) => block.type === "text")
    .map((block) => text(block.text))
    .join("");
}

function toolCallBlock(
  message: unknown,
  contentIndex: unknown,
): ToolCallBlock | null {
  const blocks = contentBlocks(message);
  const indexed =
    typeof contentIndex === "number" ? blocks[contentIndex] : undefined;
  const block =
    indexed?.type === "toolCall"
      ? indexed
      : blocks.find((candidate) => candidate.type === "toolCall");
  const id = text(block?.id);
  const name = text(block?.name);
  if (!block || !id || !name) return null;
  return {
    id,
    name,
    arguments: block.arguments,
    partialJson: text(block.partialJson),
  };
}

/**
 * Translates one run's Pi session events into AG-UI events.
 *
 * It owns the per-id discipline a client's reducer depends on: a message or
 * tool call is opened once, closed before the next thing opens, and nothing
 * follows the run's terminal event. `serveAgUi` sends `RUN_STARTED`, so the
 * translator starts at the first content event and ends at `finish()`.
 */
export class AgUiRunTranslator {
  private openTextId: string | null = null;
  private openReasoningId: string | null = null;
  private readonly toolCalls = new Map<
    string,
    { args: string; ended: boolean }
  >();
  private streamedText = false;
  /** The text of the assistant message in progress, which its tool calls belong to. */
  private parentTextId: string | null = null;
  private segmentOrdinal = 0;
  private resultOrdinal = 0;
  private terminal = false;
  private failure: string | null = null;

  constructor(
    private readonly threadId: string,
    private readonly runId: string,
  ) {}

  translate(event: PiSessionEventLike): AGUIEvent[] {
    if (this.terminal) return [];
    switch (event.type) {
      case "message_start":
        if (record(event.message)?.role === "assistant") {
          this.parentTextId = null;
        }
        return [];
      case "message_update":
        return this.messageUpdate(event);
      case "message_end":
        return this.messageEnd(event);
      case "tool_execution_start":
        return this.toolStart(event);
      case "tool_execution_update":
        return this.toolUpdate(event);
      case "tool_execution_end":
        return this.toolEnd(event);
      case "compaction_start":
        return this.compaction("running", event);
      case "compaction_end":
        return this.compactionEnd(event);
      case "agent_end":
        return this.closeOpen();
      default:
        return [];
    }
  }

  /**
   * The run's terminal event: `RUN_ERROR` when the last model call failed,
   * `RUN_FINISHED` otherwise. A turn the caller aborted finishes, since
   * stopping it is what the caller asked for.
   */
  finish(aborted = false): AGUIEvent[] {
    if (this.terminal) return [];
    this.terminal = true;
    const events = this.closeOpen();
    if (this.failure !== null && !aborted) {
      return [...events, { type: EventType.RUN_ERROR, message: this.failure }];
    }
    return [
      ...events,
      {
        type: EventType.RUN_FINISHED,
        threadId: this.threadId,
        runId: this.runId,
      },
    ];
  }

  private messageUpdate(event: PiSessionEventLike): AGUIEvent[] {
    const update = record(event.assistantMessageEvent);
    if (!update) return [];
    const delta = text(update.delta);

    if (update.type === "text_delta" && delta) {
      this.streamedText = true;
      const events = this.closeReasoning();
      if (!this.openTextId) {
        this.openTextId = this.nextMessageId("text");
        this.parentTextId = this.openTextId;
        events.push({
          type: EventType.TEXT_MESSAGE_START,
          messageId: this.openTextId,
          role: "assistant",
        });
      }
      events.push({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: this.openTextId,
        delta,
      });
      return events;
    }

    if (update.type === "thinking_delta" && delta) {
      const events = this.closeText();
      if (!this.openReasoningId) {
        this.openReasoningId = this.nextMessageId("reasoning");
        events.push(
          { type: EventType.REASONING_START, messageId: this.openReasoningId },
          {
            type: EventType.REASONING_MESSAGE_START,
            messageId: this.openReasoningId,
            role: "reasoning",
          },
        );
      }
      events.push({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: this.openReasoningId,
        delta,
      });
      return events;
    }

    if (text(update.type).startsWith("toolcall_")) {
      const block = toolCallBlock(
        event.message ?? update.partial,
        update.contentIndex,
      );
      return block ? this.toolCallUpdate(text(update.type), block, delta) : [];
    }
    return [];
  }

  private toolCallUpdate(
    kind: string,
    block: ToolCallBlock,
    delta: string,
  ): AGUIEvent[] {
    const known = this.toolCalls.has(block.id);
    const events = known ? [] : this.openToolCall(block.id, block.name);
    const call = this.toolCalls.get(block.id);
    if (!call || call.ended) return events;

    if (kind === "toolcall_delta") {
      // A call first seen mid-stream has arguments this translator never forwarded.
      const args = delta || (known ? "" : block.partialJson);
      if (args) events.push(this.toolCallArgs(block.id, call, args));
    }
    if (kind === "toolcall_end") {
      if (!call.args) {
        const args = serialize(block.arguments ?? {});
        if (args) events.push(this.toolCallArgs(block.id, call, args));
      }
      call.ended = true;
      events.push({ type: EventType.TOOL_CALL_END, toolCallId: block.id });
    }
    return events;
  }

  private openToolCall(toolCallId: string, toolCallName: string): AGUIEvent[] {
    // A model can stream several calls' arguments interleaved, so another
    // call stays open until its own end.
    const events = [...this.closeReasoning(), ...this.closeText()];
    this.toolCalls.set(toolCallId, { args: "", ended: false });
    events.push({
      type: EventType.TOOL_CALL_START,
      toolCallId,
      toolCallName,
      ...(this.parentTextId ? { parentMessageId: this.parentTextId } : {}),
    });
    return events;
  }

  private toolCallArgs(
    toolCallId: string,
    call: { args: string },
    delta: string,
  ): AGUIEvent {
    call.args += delta;
    return { type: EventType.TOOL_CALL_ARGS, toolCallId, delta };
  }

  /**
   * An assistant message boundary. A provider path that does not stream sends
   * its text only here, so it is emitted whole or the message would be lost.
   */
  private messageEnd(event: PiSessionEventLike): AGUIEvent[] {
    const events = this.closeOpen();
    const streamed = this.streamedText;
    this.streamedText = false;
    const message = record(event.message);
    if (message?.role !== "assistant") return events;
    this.failure = text(message.errorMessage) || null;
    const content = streamed ? "" : messageText(message);
    if (!content) return events;
    const messageId = this.nextMessageId("text");
    this.parentTextId = messageId;
    events.push(
      { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: content },
      { type: EventType.TEXT_MESSAGE_END, messageId },
    );
    return events;
  }

  private toolStart(event: PiSessionEventLike): AGUIEvent[] {
    const toolCallId = text(event.toolCallId);
    if (!toolCallId) return [];
    const call = this.toolCalls.get(toolCallId);
    if (call) {
      if (call.ended) return [];
      call.ended = true;
      return [{ type: EventType.TOOL_CALL_END, toolCallId }];
    }
    // A call the model did not stream arrives whole, so its lifecycle is one burst.
    const events = this.openToolCall(
      toolCallId,
      text(event.toolName) || "tool",
    );
    events.push(
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId,
        delta: serialize(event.args ?? {}),
      },
      { type: EventType.TOOL_CALL_END, toolCallId },
    );
    this.toolCalls.set(toolCallId, { args: "", ended: true });
    return events;
  }

  private toolUpdate(event: PiSessionEventLike): AGUIEvent[] {
    const toolCallId = text(event.toolCallId);
    if (!toolCallId) return [];
    return [
      {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: `${this.runId}:activity:tool:${toolCallId}`,
        activityType: "tool_call_progress",
        replace: true,
        content: {
          toolCallId,
          toolName: text(event.toolName) || null,
          output: record(event.partialResult) ?? {},
        },
      },
    ];
  }

  private toolEnd(event: PiSessionEventLike): AGUIEvent[] {
    const toolCallId = text(event.toolCallId);
    if (!toolCallId) return [];
    return [
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: `${this.runId}:result:${this.resultOrdinal++}`,
        toolCallId,
        content: serialize(event.result),
        role: "tool",
      },
    ];
  }

  private compaction(
    status: string,
    event: PiSessionEventLike,
    extra: Fields = {},
  ): AGUIEvent[] {
    return [
      ...this.closeOpen(),
      {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: `${this.runId}:activity:compaction`,
        activityType: "compaction",
        replace: true,
        content: { status, reason: text(event.reason) || null, ...extra },
      },
    ];
  }

  private compactionEnd(event: PiSessionEventLike): AGUIEvent[] {
    const errorMessage = text(event.errorMessage);
    const status =
      event.aborted === true
        ? "aborted"
        : errorMessage
          ? "error"
          : text(record(event.result)?.summary)
            ? "complete"
            : "skipped";
    return this.compaction(status, event, {
      willRetry: event.willRetry === true,
      errorMessage: errorMessage || null,
    });
  }

  private closeOpen(): AGUIEvent[] {
    const events = [...this.closeReasoning(), ...this.closeText()];
    for (const [toolCallId, call] of this.toolCalls) {
      if (call.ended) continue;
      call.ended = true;
      events.push({ type: EventType.TOOL_CALL_END, toolCallId });
    }
    return events;
  }

  private closeText(): AGUIEvent[] {
    if (!this.openTextId) return [];
    const messageId = this.openTextId;
    this.openTextId = null;
    return [{ type: EventType.TEXT_MESSAGE_END, messageId }];
  }

  private closeReasoning(): AGUIEvent[] {
    if (!this.openReasoningId) return [];
    const messageId = this.openReasoningId;
    this.openReasoningId = null;
    return [
      { type: EventType.REASONING_MESSAGE_END, messageId },
      { type: EventType.REASONING_END, messageId },
    ];
  }

  private nextMessageId(kind: "text" | "reasoning"): string {
    return `${this.runId}:${kind}:${this.segmentOrdinal++}`;
  }
}
