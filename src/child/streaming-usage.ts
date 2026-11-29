/**
 * Usage of a child's assistant message while it streams. A provider reports
 * input and cache tokens when the message starts and output only when it ends,
 * so output is estimated from the characters streamed so far, at four to a
 * token, and priced at the run's last completed rate. `message_end` replaces
 * the estimate with the real total.
 */

export interface RunUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

interface StreamingUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Cost the provider has reported so far, less its output cost. */
  cost: number;
  /** Output cost the provider has reported so far, covering `output` tokens. */
  outputCost: number;
  chars: number;
}

/** Cost of one output token at the rate of the run's last completed message. */
export interface StreamingState {
  streaming?: StreamingUsage;
  outputRate?: number;
}

const STREAMED_DELTAS = new Set([
  "text_delta",
  "thinking_delta",
  "toolcall_delta",
]);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const number = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const reportedCost = (
  usage: Record<string, unknown> | undefined,
): { cost: number; outputCost: number } => {
  const cost = asRecord(usage?.cost);
  const outputCost = number(cost?.output);
  return { cost: number(cost?.total) - outputCost, outputCost };
};

/**
 * Applies one child session event to the run's streaming state. True when a
 * message started, the one moment worth an update of its own; deltas are read
 * by the next redraw.
 */
export function applyStreamingEvent(
  state: StreamingState,
  event: unknown,
): boolean {
  const record = asRecord(event);
  const message = asRecord(record?.message);
  if (message?.role !== "assistant") return false;
  if (record?.type === "message_start") {
    const usage = asRecord(message.usage);
    state.streaming = {
      input: number(usage?.input),
      output: number(usage?.output),
      cacheRead: number(usage?.cacheRead),
      cacheWrite: number(usage?.cacheWrite),
      ...reportedCost(usage),
      chars: 0,
    };
    return true;
  }
  if (record?.type === "message_update") {
    // Some providers report input and cache usage only after the message starts.
    const usage = asRecord(message.usage);
    if (state.streaming && usage) {
      state.streaming.input = number(usage.input);
      state.streaming.output = number(usage.output);
      state.streaming.cacheRead = number(usage.cacheRead);
      state.streaming.cacheWrite = number(usage.cacheWrite);
      Object.assign(state.streaming, reportedCost(usage));
    }
    const delta = asRecord(record.assistantMessageEvent);
    if (
      state.streaming &&
      typeof delta?.type === "string" &&
      STREAMED_DELTAS.has(delta.type) &&
      typeof delta.delta === "string"
    )
      state.streaming.chars += delta.delta.length;
    return false;
  }
  if (record?.type === "message_end") {
    const usage = asRecord(message.usage);
    const output = number(usage?.output);
    const outputCost = number(asRecord(usage?.cost)?.output);
    if (output > 0 && outputCost > 0) state.outputRate = outputCost / output;
    state.streaming = undefined;
  }
  return false;
}

/** The run's completed usage plus each streaming message's estimate. */
export function liveUsage(
  completed: RunUsage | undefined,
  states: Iterable<StreamingState>,
): RunUsage | undefined {
  let total = completed;
  for (const state of states) {
    const streaming = state.streaming;
    if (!streaming) continue;
    const output = Math.max(streaming.output, Math.ceil(streaming.chars / 4));
    const covered = streaming.outputCost > 0 ? streaming.output : 0;
    const base = total ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    };
    total = {
      input: base.input + streaming.input,
      output: base.output + output,
      cacheRead: base.cacheRead + streaming.cacheRead,
      cacheWrite: base.cacheWrite + streaming.cacheWrite,
      cost:
        base.cost +
        streaming.cost +
        streaming.outputCost +
        (output - covered) * (state.outputRate ?? 0),
    };
  }
  return total;
}
