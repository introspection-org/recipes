/** A child run's summary, as the `agent` tool and the agents widget read it. */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { toolActivity, type AgentRunSummary } from "../agents.js";
import type { ChildRunSnapshot } from "./agent-store.js";
import type { AgentStatusNote } from "./messages.js";
import { liveUsage, type StreamingState } from "./streaming-usage.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function controllerSummary(
  run: ChildRunSnapshot & {
    streaming?: Map<string, StreamingState>;
    statusNote?: AgentStatusNote & { at?: number };
    queued?: boolean;
    blocked?: string;
    reportedFailure?: string;
  },
  status: AgentRunSummary["status"] = run.status,
): AgentRunSummary {
  const streaming = run.streaming;
  const startedAt = Date.parse(run.startedAt);
  const completedAt = run.completedAt ? Date.parse(run.completedAt) : undefined;
  const running = [...run.toolCalls]
    .reverse()
    .find((call) => call.status === "running");
  // The last call stays on the line while the model thinks, so it doesn't flash between tools.
  const latest = running ?? run.toolCalls.at(-1);
  const currentActivity = latest && toolActivity(latest.name, latest.args);
  const usage = liveUsage(run.usage, streaming?.values() ?? []);
  return {
    agent_run_id: run.id,
    invocation_name: run.agent,
    agent_name: run.agent,
    ...(run.queued ? { queued: true } : {}),
    ...(run.blocked !== undefined ? { blocked: run.blocked } : {}),
    ...(run.reportedFailure !== undefined
      ? { reported_failure: run.reportedFailure }
      : {}),
    label: run.label ?? run.agent,
    prompt: run.prompt,
    status,
    started_at: Number.isFinite(startedAt) ? startedAt : Date.now(),
    ...(completedAt !== undefined && Number.isFinite(completedAt)
      ? { completed_at: completedAt }
      : {}),
    last_activity_at:
      completedAt !== undefined && Number.isFinite(completedAt)
        ? completedAt
        : Number.isFinite(startedAt)
          ? startedAt
          : Date.now(),
    ...(running ? { current_tool: running.name } : {}),
    ...(currentActivity ? { current_activity: currentActivity } : {}),
    ...(latest && Number.isFinite(Date.parse(latest.startedAt))
      ? { activity_at: Date.parse(latest.startedAt) }
      : {}),
    ...(run.statusNote ? { status_text: run.statusNote.text } : {}),
    ...(run.statusNote?.at !== undefined
      ? { status_at: run.statusNote.at }
      : {}),
    ...(run.statusNote?.usage ? { reported_usage: run.statusNote.usage } : {}),
    nested_tools: run.toolCalls.map((call) => ({
      toolName: call.name,
      verb: call.name,
      detail: call.output ?? call.error ?? "",
      ...(isRecord(call.args) ? { toolInput: call.args } : {}),
    })),
    output_preview: run.output,
    output: run.output,
    error: run.error,
    ...(usage
      ? {
          usage: {
            input_tokens: usage.input,
            output_tokens: usage.output,
            cache_read_tokens: usage.cacheRead,
            cache_write_tokens: usage.cacheWrite,
            cost_usd: usage.cost,
            ...(run.pricing ? { pricing: run.pricing } : {}),
          },
        }
      : {}),
    ...(run.cwd ? { cwd: run.cwd } : {}),
    ...(run.model ? { model: run.model } : {}),
    ...(run.thinkingLevel
      ? { thinking_level: run.thinkingLevel as ThinkingLevel }
      : {}),
  };
}
