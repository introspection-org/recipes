import { describe, expect, it, vi } from "vitest";
import {
  createAgentTool,
  runProgress,
  toolActivity,
  type AgentRunController,
  type AgentRunSummary,
} from "../src/agents.js";

const run = (overrides: Partial<AgentRunSummary> = {}): AgentRunSummary => ({
  agent_run_id: "agent-run-6",
  invocation_name: "proposer",
  agent_name: "proposer",
  label: "preview-attempt-1",
  prompt: "fix it",
  status: "running",
  started_at: 0,
  last_activity_at: 0,
  ...overrides,
});

describe("runProgress", () => {
  it("shows a bash call's activity while keeping its tool name", () => {
    const run = {
      agent_run_id: "agent-run-1",
      invocation_name: "runner",
      agent_name: "runner",
      label: "runner",
      prompt: "p",
      status: "running" as const,
      started_at: 0,
      last_activity_at: 0,
      current_tool: "bash",
      current_activity: "npm test",
    };
    expect(runProgress(run, 5_000)).toBe("00:05 · npm test");
    expect(run.current_tool).toBe("bash");
  });

  it("keeps a run's latest status note in view while it blocks in a command", () => {
    const line = runProgress(
      run({
        status_text: "night 2/5 started: task 01a2",
        current_tool: "bash",
        current_activity: "seen=$(count); while kill -0 41 2>/dev/null…",
      }),
      5_000,
    );
    expect(line).toBe(
      "00:05 · night 2/5 started: task 01a2 · seen=$(count); while kill -0 41 2>/dev/null…",
    );
  });

  it("marks a subscription's cost and leaves out a cost with no price", () => {
    const run = {
      agent_run_id: "agent-run-1",
      invocation_name: "reader",
      agent_name: "reader",
      label: "reader",
      prompt: "p",
      status: "completed" as const,
      started_at: 0,
      completed_at: 57_000,
      last_activity_at: 57_000,
      usage: {
        input_tokens: 20_000,
        output_tokens: 2_500,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.0033,
      },
    };
    const priced = { subscription: true, priced: true };
    expect(
      runProgress({ ...run, usage: { ...run.usage, pricing: priced } }),
    ).toBe("↑20k ↓2.5k · $0.003 (sub) · 00:57");
    const unpriced = { subscription: true, priced: false };
    expect(
      runProgress({ ...run, usage: { ...run.usage, pricing: unpriced } }),
    ).toBe("↑20k ↓2.5k · 00:57");
  });

  it("shows a running run's time, output tokens, cost and current tool", () => {
    const line = runProgress(
      run({
        current_tool: "edit",
        usage: {
          input_tokens: 12,
          output_tokens: 2300,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cost_usd: 0.09,
        },
      }),
      40_000,
    );
    expect(line).toBe("↑12 ↓2.3k · $0.090 · 00:40 · edit");
  });

  it("shows only the time before the first model call ends", () => {
    expect(runProgress(run(), 5_000)).toBe("00:05");
  });

  it("stops the clock and drops the tool once the run ends", () => {
    const line = runProgress(
      run({
        status: "completed",
        completed_at: 127_000,
        current_tool: "bash",
        usage: {
          input_tokens: 0,
          output_tokens: 15_218,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cost_usd: 0.6,
        },
      }),
      999_000,
    );
    expect(line).toBe("↓15k · $0.600 · 02:07");
  });
});

describe("toolActivity", () => {
  it("shows a bash call's command, without its leading cd and set -e", () => {
    expect(
      toolActivity("bash", {
        command:
          "set -e; cd /work/recipe && introspection eval run -r trivia-night\necho done",
      }),
    ).toBe("introspection eval run -r trivia-night");
  });

  it("drops a leading cd that ends with a semicolon", () => {
    expect(
      toolActivity("bash", {
        command: "cd /work/m4/repo/recipe-operator; git status --short",
      }),
    ).toBe("git status --short");
  });

  it("cuts a long command to about 40 characters", () => {
    expect(
      toolActivity("bash", {
        command:
          "introspection eval run -r trivia-night --commit-sha 34b200d63f910adc",
      }),
    ).toBe("introspection eval run -r trivia-night…");
  });

  it("keeps any other tool's name, and bash's when there is no command", () => {
    expect(toolActivity("edit", { path: "SYSTEM.md" })).toBe("edit");
    expect(toolActivity("bash", {})).toBe("bash");
  });
});

describe("waiting on a run", () => {
  it("reports the run's progress while it waits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      let running = true;
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const summary = (): AgentRunSummary =>
        run({
          status: running ? "running" : "completed",
          ...(running ? {} : { completed_at: 60_000, output: "done" }),
          current_tool: "bash",
          usage: {
            input_tokens: 1,
            output_tokens: 2100,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost_usd: 0.31,
          },
        });
      const controller = {
        get: () => summary(),
        list: () => [summary()],
        wait: async () => {
          await done;
          return summary();
        },
      } as unknown as AgentRunController;
      const tool = createAgentTool(controller, new Map([["proposer", {}]]));
      const updates: string[] = [];
      const waiting = tool.execute(
        "call-wait",
        { action: "wait", id: "agent-run-6" },
        undefined,
        (update: any) => updates.push(update.content[0].text),
        {} as any,
      );
      await vi.advanceTimersByTimeAsync(2_100);
      expect(updates.length).toBeGreaterThanOrEqual(3);
      expect(updates.at(-1)).toBe(
        "Waiting for run agent-run-6 (proposer: preview-attempt-1) [running · ↑1 ↓2.1k · $0.310 · 00:02 · bash]",
      );
      running = false;
      finish();
      const result = await waiting;
      expect(result.content[0]).toEqual(
        expect.objectContaining({
          text: expect.stringContaining("[completed · "),
        }),
      );
      const count = updates.length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(updates.length).toBe(count);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("runProgress with reported usage", () => {
  it("shows the reported total apart from the run's own usage", () => {
    const line = runProgress(
      run({
        status: "running",
        usage: {
          input_tokens: 1_200,
          output_tokens: 300,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cost_usd: 0.01,
        },
        reported_usage: {
          input_tokens: 40_000,
          output_tokens: 6_000,
          cost_usd: 0.42,
        },
      }),
      9_000,
    );
    expect(line).toBe(
      "↑1.2k ↓300 · $0.010 · reported ↑40k ↓6.0k $0.420 · 00:09",
    );
  });
});
