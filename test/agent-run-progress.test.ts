import { describe, expect, it, vi } from "vitest";
import { displayCwd } from "../src/agent-tool/run-cwd.js";
import {
  createAgentTool,
  runProgress,
  runTotals,
  toolActivity,
  waitedTotals,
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

  it("shows the status note while no command started after it, else the command", () => {
    const blocked = run({
      status_text: "night 2/5 started: task 01a2",
      status_at: 3_000,
      current_tool: "bash",
      current_activity: "seen=$(count); while kill -0 41 2>/dev/null…",
      activity_at: 1_000,
    });
    expect(runProgress(blocked, 5_000)).toBe(
      "00:05 · night 2/5 started: task 01a2",
    );
    expect(runProgress({ ...blocked, activity_at: 4_000 }, 5_000)).toBe(
      "00:05 · seen=$(count); while kill -0 41 2>/dev/null…",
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
  it("shows nothing while it waits, then the output and the run's totals", async () => {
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
          cwd: "examples/trivia-night",
          reported_usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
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
      expect(updates).toEqual([]);
      running = false;
      finish();
      const result = await waiting;
      expect(result.content[0]).toEqual(
        expect.objectContaining({
          text: "run agent-run-6 (proposer: preview-attempt-1) in examples/trivia-night [completed · 01:00 · ↑1 ↓2.1k · $0.310]\ndone",
        }),
      );
      await vi.advanceTimersByTimeAsync(3_000);
      expect(updates).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a run's usage with what it reported", () => {
  const own = {
    input_tokens: 1_200,
    output_tokens: 300,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0.01,
    pricing: { subscription: true, priced: true },
  };
  const reported = { input_tokens: 40_000, output_tokens: 6_000 };

  it("is one figure, without (sub) once the reported part has a cost", () => {
    const line = runProgress(
      run({ usage: own, reported_usage: { ...reported, cost_usd: 0.42 } }),
      9_000,
    );
    expect(line).toBe("↑41k ↓6.3k · $0.430 · 00:09");
  });

  it("drops (sub) once the run reports usage, even with no cost yet", () => {
    const line = runProgress(
      run({ usage: own, reported_usage: { ...reported, cost_usd: 0 } }),
      9_000,
    );
    expect(line).toBe("↑41k ↓6.3k · $0.010 · 00:09");
    const none = { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
    expect(runProgress(run({ usage: own, reported_usage: none }), 9_000)).toBe(
      "↑1.2k ↓300 · $0.010 · 00:09",
    );
  });

  it("shows nothing for an empty report", () => {
    const line = runProgress(
      run({
        reported_usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
      }),
      9_000,
    );
    expect(line).toBe("00:09");
  });

  it("ends a settled run's line with status, time and that figure", () => {
    const settled = run({
      status: "completed",
      completed_at: 520_000,
      usage: own,
      reported_usage: { ...reported, cost_usd: 0.21 },
    });
    expect(runTotals(settled)).toBe("completed · 08:40 · ↑41k ↓6.3k · $0.220");
    expect(runTotals({ ...settled, reported_usage: undefined })).toBe(
      "completed · 08:40 · ↑1.2k ↓300 · $0.010 (sub)",
    );
  });
});

describe("waitedTotals", () => {
  it("is a waited call's one line once what it waited on has ended", () => {
    const batch = {
      batch_id: "batch-1",
      agent: "explorer",
      rows: 2,
      running: 0,
      queued: 0,
      usage: { input_tokens: 1_200, output_tokens: 300, cost_usd: 0.12 },
      results_path: "out/results.jsonl",
      outcome: {
        completed: 2,
        failed: 0,
        already_completed: 0,
        not_started: 0,
        stopped: false,
      },
    };
    expect(waitedTotals({ action: "batch", wait: true }, { batch })).toBe(
      "2 succeeded · 0 failed · 0 already done · ↑1.2k ↓300 · $0.120 · results: out/results.jsonl",
    );
    const done = run({ status: "completed", completed_at: 3_000 });
    expect(waitedTotals({ action: "wait" }, { agent: done })).toBe(
      "completed · 00:03",
    );
    expect(waitedTotals({ action: "wait" }, { agent: run() })).toBeUndefined();
    expect(waitedTotals({ action: "status" }, { agent: done })).toBeUndefined();
  });
});

describe("displayCwd", () => {
  it("is relative inside the parent's folder, else uses ~ for home", () => {
    const home = "/Users/me";
    expect(
      displayCwd("/Users/me/m4/repo/examples", "/Users/me/m4/repo", home),
    ).toBe("examples");
    expect(displayCwd("/Users/me/other", "/Users/me/m4/repo", home)).toBe(
      "~/other",
    );
    expect(displayCwd("/srv/work", "/Users/me/m4/repo", home)).toBe(
      "/srv/work",
    );
  });
});
