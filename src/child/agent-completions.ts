/**
 * Child agent-run completion queue.
 *
 * When a background child run settles as `completed`/`failed`, the extension
 * enqueues an envelope here. The registered deliverer — wired up in
 * `pi-extension.ts` — drains the queue into a parent-waking custom message
 * (`pi.sendMessage(..., { triggerTurn: true })`) once the parent session is
 * idle; while the parent is mid-turn the deliverer holds the queue and
 * retries shortly after the `agent_end` boundary poke (a message queued
 * during the turn teardown itself would be stranded on current pi releases).
 *
 * Successes batch briefly so N parallel children produce one notice;
 * failures flush immediately. Runs whose terminal output the model already
 * saw synchronously (a waiting `start`, `action:"wait"` or a terminal
 * `status` read) are
 * acknowledged out of the queue so nothing is delivered
 * twice.
 */

import type { ChildRunSnapshot } from "./agent-store.js";
import type { ReportedUsage } from "./messages.js";

/** Batching window for successful completions. Failures skip it. */
export const COMPLETION_BATCH_WINDOW_MS = 2_000;

/** Cap on inline output previews; full output stays in status.json. */
export const OUTPUT_PREVIEW_CHARS = 4_000;

export interface ChildCompletionEnvelope {
  id: string;
  agent: string;
  label?: string;
  status: "completed" | "failed";
  output_preview?: string;
  error?: string;
  duration_ms?: number;
  /** Output tokens and cost in USD across the run's model calls. */
  usage?: {
    input_tokens?: number;
    output_tokens: number;
    cost_usd: number;
    pricing?: UsagePricing;
  };
}

/** `2.3k` for 2300 tokens, the count as it is under a thousand. */
function compactTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

/** `↑212 ↓53k`, input and output tokens as Pi's footer writes them, each left out at 0. */
function tokenText(input: number, output: number): string {
  return [
    ...(input > 0 ? [`↑${compactTokens(input)}`] : []),
    ...(output > 0 ? [`↓${compactTokens(output)}`] : []),
  ].join(" ");
}

/** How a run's model calls are paid for. */
export interface UsagePricing {
  /** Every model it called runs on a subscription, which Pi's footer marks `(sub)`. */
  subscription: boolean;
  /** A model it called has a price; with none, its cost of 0 says nothing. */
  priced: boolean;
}

/** `$0.004 (sub)`, to three places as Pi's footer shows cost; none for a run whose models have no price. */
function costText(cost: number, pricing?: UsagePricing): string | undefined {
  if (pricing?.priced === false) return undefined;
  return `$${cost.toFixed(3)}${pricing?.subscription ? " (sub)" : ""}`;
}

/** A run's tokens and cost, and how its models are paid for. */
export interface RunUsage {
  input_tokens?: number;
  output_tokens: number;
  cost_usd: number;
  pricing?: UsagePricing;
}

/** A run's usage as its snapshot counts it, in the shape its lines take. */
export function runUsage(
  usage: { input: number; output: number; cost: number } | undefined,
  pricing?: UsagePricing,
): RunUsage | undefined {
  if (!usage) return undefined;
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    cost_usd: usage.cost,
    ...(pricing ? { pricing } : {}),
  };
}

/**
 * A run's own usage plus what it reported for work it ran elsewhere, as one
 * figure. A run that reports usage at all, even none yet, runs work off its
 * subscription, so it never shows `(sub)`.
 */
export function combinedUsage(
  own: RunUsage | undefined,
  reported: ReportedUsage | undefined,
): RunUsage | undefined {
  const empty =
    !reported ||
    reported.input_tokens + reported.output_tokens + reported.cost_usd === 0;
  if (!reported || (empty && !own)) return own;
  const pricing = {
    subscription: false,
    priced: reported.cost_usd > 0 || own?.pricing?.priced !== false,
  };
  return {
    input_tokens: (own?.input_tokens ?? 0) + reported.input_tokens,
    output_tokens: (own?.output_tokens ?? 0) + reported.output_tokens,
    cost_usd: (own?.cost_usd ?? 0) + reported.cost_usd,
    ...(pricing ? { pricing } : {}),
  };
}

/** Several runs' pricing: a subscription only if every one is, priced if any one is. */
export function mergePricing(
  a: UsagePricing | undefined,
  b: UsagePricing | undefined,
): UsagePricing | undefined {
  if (!a || !b) return a ?? b;
  return {
    subscription: a.subscription && b.subscription,
    priced: a.priced || b.priced,
  };
}

/** Several runs' usage as one. */
export function sumUsage(usages: readonly (RunUsage | undefined)[]): RunUsage {
  const total: RunUsage = { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
  for (const usage of usages) {
    if (!usage) continue;
    total.input_tokens! += usage.input_tokens ?? 0;
    total.output_tokens += usage.output_tokens;
    total.cost_usd += usage.cost_usd;
    const pricing = mergePricing(total.pricing, usage.pricing);
    if (pricing) total.pricing = pricing;
  }
  return total;
}

/** `["↑212 ↓53k", "$0.600 (sub)"]`: a run's tokens and cost, each left out when there is none. */
export function usageParts(usage: RunUsage | undefined): string[] {
  if (!usage) return [];
  const tokens = tokenText(usage.input_tokens ?? 0, usage.output_tokens);
  const cost = costText(usage.cost_usd, usage.pricing);
  return [...(tokens ? [tokens] : []), ...(cost ? [cost] : [])];
}

/** `↑212 ↓53k · $0.600 (sub)`: a run's tokens and cost, as Pi's footer writes them. */
export function usageText(usage: RunUsage): string {
  return usageParts(usage).join(" · ");
}

/** `reported`: what the run reported for work it ran elsewhere, counted in its usage. */
export function envelopeFromRun(
  run: ChildRunSnapshot,
  reported?: ReportedUsage,
): ChildCompletionEnvelope | null {
  if (run.status !== "completed" && run.status !== "failed") return null;
  const started = Date.parse(run.startedAt);
  const completed = run.completedAt ? Date.parse(run.completedAt) : NaN;
  const duration =
    Number.isFinite(started) &&
    Number.isFinite(completed) &&
    completed >= started
      ? completed - started
      : undefined;
  const usage = combinedUsage(runUsage(run.usage, run.pricing), reported);
  return {
    id: run.id,
    agent: run.agent,
    label: run.label,
    status: run.status,
    output_preview: run.output?.slice(0, OUTPUT_PREVIEW_CHARS),
    error: run.error,
    duration_ms: duration,
    ...(usage ? { usage } : {}),
  };
}

/**
 * Model-facing notice. The `<agent_run_completions>` wrapper marks it as a
 * runtime notification rather than user input.
 */
export function renderCompletionNotice(
  batch: readonly ChildCompletionEnvelope[],
): string {
  const blocks = batch.map((envelope) => {
    const label = envelope.label ? `: ${envelope.label}` : "";
    const usage = envelope.usage ? ` · ${usageText(envelope.usage)}` : "";
    const header = `run ${envelope.id} (${envelope.agent}${label}) [${envelope.status}${usage}]`;
    const body =
      envelope.status === "failed"
        ? `Agent failed: ${envelope.error ?? "unknown error"}`
        : envelope.output_preview?.trim() || "(no output)";
    return `${header}\n${body}`;
  });
  return [
    "<agent_run_completions>",
    'The following background agent run(s) finished. This is a runtime notification, not a user message. Review the results, continue the task, and reply to the user with anything they need to know. Use the agent tool with action "status" and the run id for full output.',
    "",
    blocks.join("\n\n"),
    "</agent_run_completions>",
  ].join("\n");
}

export class ChildCompletionQueue {
  private pending: ChildCompletionEnvelope[] = [];
  private deliverer: (() => void) | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private deliveryScheduled = false;

  setDeliverer(deliverer: (() => void) | null): void {
    this.deliverer = deliverer;
    if (deliverer && this.pending.length > 0) this.flushNow();
  }

  enqueue(envelope: ChildCompletionEnvelope): void {
    this.pending.push(envelope);
    if (envelope.status === "failed") {
      this.flushNow();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(
        () => this.flushNow(),
        COMPLETION_BATCH_WINDOW_MS,
      );
      this.flushTimer.unref?.();
    }
  }

  /**
   * Re-attempt delivery of anything still queued (no-op when empty). Called
   * at the `agent_end` settle boundary: a batch held mid-turn delivers here,
   * bypassing any open batch window.
   */
  poke(): void {
    if (this.pending.length === 0) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.deliverer?.();
  }

  /**
   * Drop queued envelopes whose terminal output the model just saw
   * synchronously (wait or terminal status read).
   */
  acknowledge(ids: readonly string[]): void {
    if (ids.length === 0 || this.pending.length === 0) return;
    const acknowledged = new Set(ids);
    this.pending = this.pending.filter(
      (envelope) => !acknowledged.has(envelope.id),
    );
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  consumeBatch(): ChildCompletionEnvelope[] {
    if (this.pending.length === 0) return [];
    return this.pending.splice(0);
  }

  clear(): void {
    this.pending = [];
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.deliveryScheduled) return;
    this.deliveryScheduled = true;
    queueMicrotask(() => {
      this.deliveryScheduled = false;
      this.deliverer?.();
    });
  }
}
