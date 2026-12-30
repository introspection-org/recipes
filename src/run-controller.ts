import { randomUUID } from "node:crypto";
import type { CredentialStore } from "@earendil-works/pi-ai";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import type {
  AgentRunEventObserver,
  AgentRunController,
  AgentRunStatus,
  AgentRunSummary,
} from "./agents.js";
import { notifyAgentRunEvent } from "./agents.js";
import { runCwd } from "./agent-tool/run-cwd.js";
import {
  REVIEWER_API_BINDINGS,
  reviewerRecipe,
} from "./agent-tool/reviewer.js";
import { promptResultError, promptResultText } from "./child/agent.js";
import {
  AgentInbox,
  ROOT_AGENT,
  renderAgentMessage,
  renderAgentMessages,
  type AgentMessageBus,
} from "./child/messages.js";
import {
  createIsolatedChildSession,
  type IsolatedChildSessionHandle,
} from "./child/session.js";
import type {
  CreateAgentSessionInternalOptions,
  RecipeSessionOtelOptions,
  RecipeSessionHandle,
} from "./session.js";
import type { ApiLocalConfig } from "./api-bindings.js";
import type { RecipeClockOptions } from "./clock.js";
import type { MemoryContextOverride, MemoryContextSource } from "./memory.js";
import type { ResolvedRecipe } from "./recipe/resolve.js";
import type { RecipeAgentSessionConfig } from "./recipe/session.js";

/** How many subagent runs of one session run at once, unless the host sets another limit. */
export const DEFAULT_SUBAGENT_CONCURRENCY = 4;

interface MessageUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

/** A run's usage with one more assistant message's added. */
function addUsage(
  total: AgentRunSummary["usage"],
  usage: MessageUsage,
): NonNullable<AgentRunSummary["usage"]> {
  const n = (value: number | undefined) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return {
    input_tokens: (total?.input_tokens ?? 0) + n(usage.input),
    output_tokens: (total?.output_tokens ?? 0) + n(usage.output),
    cache_read_tokens: (total?.cache_read_tokens ?? 0) + n(usage.cacheRead),
    cache_write_tokens: (total?.cache_write_tokens ?? 0) + n(usage.cacheWrite),
    cost_usd: (total?.cost_usd ?? 0) + n(usage.cost?.total),
  };
}
export interface InProcessRunControllerOptions {
  recipe: ResolvedRecipe;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Where the host prepared the Python environments; see `pythonEnvironmentRoot` on the session. */
  pythonEnvironmentRoot?: string;
  /** The root's resolved API bindings, so every child binds the same hosts the same way. */
  apiBindings?: ApiLocalConfig;
  credentials?: CredentialStore;
  /** The root's host settings; each child layers its own `session` policy over them. */
  settingsManager?: SettingsManager;
  memory?: MemoryContextSource;
  memoryOverride?: MemoryContextOverride;
  /** The root's clock options, so every child reads the same clock. */
  clock?: RecipeClockOptions;
  /** Concurrent child runs; excess starts queue. Default the agent's `session.max_concurrency`, then 4. */
  concurrency?: number;
  /** The delegating agent's `session` block; its children use their own. */
  sessionConfig?: RecipeAgentSessionConfig | undefined;
  /** Root session instrumentation inherited by in-process child sessions. */
  otel?: RecipeSessionOtelOptions;
  /** Observe canonical Pi events from every child run, at every depth. */
  onAgentRunEvent?: AgentRunEventObserver;
  /** Depth of the runs this controller starts. Default 1 (root's children). */
  depth?: number;
  /** Run id of the session this controller serves. Default `"root"`. */
  parentAgentRunId?: string;
  /** The session's agents: each run is added by its label, and can message the others. */
  messages?: AgentMessageBus;
  /** Child session factory; defaults to `createAgentSession`. Test/DI seam. */
  sessionFactory?: (
    options: CreateAgentSessionInternalOptions,
  ) => Promise<RecipeSessionHandle>;
}

interface ChildRun {
  summary: AgentRunSummary;
  cwd: string;
  /** The Recipe its session selects its agent from: with the reviewer added, for a review. */
  recipe: ResolvedRecipe;
  handle: IsolatedChildSessionHandle | null;
  settled: Promise<void>;
  onUpdate?: ((summary: AgentRunSummary) => void | Promise<void>) | undefined;
  waiters: Array<() => void>;
  /** Asked when it gets its slot (`start`'s `admit`). */
  admit?: () => true | Promise<void>;
  /** Waits that also end once the run is blocked. */
  blockedWaiters: Array<() => void>;
  inbox?: AgentInbox;
  unregister?: () => void;
}

class RunNotFoundError extends Error {
  constructor(id: string) {
    super(`Agent run not found: ${id}`);
    this.name = "RunNotFoundError";
  }
}

/**
 * The default in-process subagent controller. Children are Recipe sessions
 * created through `createAgentSession`, with bounded concurrency. A child
 * whose agent declares subagents delegates in turn through its own
 * controller, down to `MAX_AGENT_RUN_DEPTH`. A run reports its result only
 * once the runs it started have settled and it has processed them; closing or
 * interrupting it closes or interrupts its whole subtree.
 *
 * Recovery rule every controller must honor: a child whose agent profile no
 * longer exists errors the parent's `agent` tool call — it never wedges it.
 * Here that falls out of Recipe selection: selecting an
 * unknown agent name, the run settles as `failed`, and `start`/`wait`
 * resolve with that failure.
 */
export function createInProcessRunController(
  opts: InProcessRunControllerOptions,
): AgentRunController {
  const env = opts.env ?? process.env;
  const concurrency = Math.max(
    1,
    opts.concurrency ??
      opts.sessionConfig?.maxConcurrency ??
      DEFAULT_SUBAGENT_CONCURRENCY,
  );
  const runs = new Map<string, ChildRun>();
  const depth = opts.depth ?? 1;
  const parentAgentRunId = opts.parentAgentRunId ?? "root";

  let active = 0;
  const queue: Array<() => void> = [];

  async function acquireSlot(): Promise<void> {
    if (active < concurrency) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => queue.push(resolve));
    active += 1;
  }

  function releaseSlot(): void {
    active -= 1;
    queue.shift()?.();
  }

  function touch(run: ChildRun, patch: Partial<AgentRunSummary>): void {
    run.summary = {
      ...run.summary,
      ...patch,
      last_activity_at: Date.now(),
    };
    if (run.summary.output && !patch.output_preview) {
      run.summary.output_preview = run.summary.output.slice(0, 400);
    }
    void Promise.resolve(run.onUpdate?.(run.summary)).catch(() => {});
    if (run.summary.status !== "running") {
      for (const wake of run.waiters.splice(0)) wake();
    } else if (run.summary.blocked !== undefined) {
      for (const wake of run.blockedWaiters.splice(0)) wake();
    }
  }

  function requireRun(id: string): ChildRun {
    const run = runs.get(id);
    if (!run) throw new RunNotFoundError(id);
    return run;
  }

  async function executePrompt(run: ChildRun, prompt: string): Promise<void> {
    await acquireSlot();
    let held = true;
    try {
      for (
        let ready = run.admit?.() ?? true;
        ready !== true && run.summary.status === "running";
        ready = run.admit?.() ?? true
      ) {
        releaseSlot();
        held = false;
        // Ends too when the run closes, so a close never waits on a slot.
        let onClose!: () => void;
        const closing = new Promise<void>((resolve) => (onClose = resolve));
        run.waiters.push(onClose);
        await Promise.race([ready, closing]);
        const index = run.waiters.indexOf(onClose);
        if (index >= 0) run.waiters.splice(index, 1);
        if (run.summary.status !== "running") return;
        await acquireSlot();
        held = true;
      }
      if (run.summary.status !== "running") return;
      if (!run.handle) {
        run.handle = await createIsolatedChildSession({
          recipe: run.recipe,
          agentName: run.summary.agent_name,
          cwd: run.cwd,
          // Every in-process child owns a private MCP environment. Sharing the
          // root object would either collide with its lease or expose its CLI
          // runtime to the child.
          env,
          ...(opts.pythonEnvironmentRoot
            ? { pythonEnvironmentRoot: opts.pythonEnvironmentRoot }
            : {}),
          // A review binds nothing: it loads no connector a binding could serve.
          ...(run.recipe !== opts.recipe
            ? { apiBindings: REVIEWER_API_BINDINGS }
            : opts.apiBindings
              ? { apiBindings: opts.apiBindings }
              : {}),
          ...(opts.credentials ? { credentials: opts.credentials } : {}),
          ...(opts.settingsManager
            ? { settingsManager: opts.settingsManager }
            : {}),
          ...(opts.memory ? { memory: opts.memory } : {}),
          ...(opts.memoryOverride
            ? { memoryOverride: opts.memoryOverride }
            : {}),
          ...(opts.clock ? { clock: opts.clock } : {}),
          ...(opts.otel
            ? {
                otel: {
                  ...opts.otel,
                  // Keep one conversation across the agent tree; let each
                  // child derive its own Recipe agent id and name.
                  meta: {
                    conversationId: opts.otel.meta?.conversationId,
                  },
                },
              }
            : {}),
          ...(opts.sessionFactory
            ? { sessionFactory: opts.sessionFactory }
            : {}),
          agentRunId: run.summary.agent_run_id,
          depth,
          ...(opts.messages && run.inbox
            ? {
                messages: {
                  bus: opts.messages,
                  id: run.summary.agent_run_id,
                  inbox: run.inbox,
                },
              }
            : {}),
          ...(opts.onAgentRunEvent
            ? { onAgentRunEvent: opts.onAgentRunEvent }
            : {}),
          ...(opts.concurrency !== undefined
            ? { concurrency: opts.concurrency }
            : {}),
          onEvent: (event) => {
            notifyAgentRunEvent(opts.onAgentRunEvent, {
              type: "agent_run_event",
              agent_run_id: run.summary.agent_run_id,
              parent_agent_run_id: parentAgentRunId,
              agent_name: run.summary.agent_name,
              invocation_name: run.summary.invocation_name,
              depth,
              event,
            });
            const record = event as {
              type?: string;
              toolName?: unknown;
              message?: { role?: string; usage?: MessageUsage };
            };
            if (
              record.type === "message_end" &&
              record.message?.role === "assistant" &&
              record.message.usage
            ) {
              touch(run, {
                usage: addUsage(run.summary.usage, record.message.usage),
              });
            }
            if (record.type === "tool_execution_start") {
              const tool = String(record.toolName ?? "");
              touch(run, {
                current_tool: tool,
                current_activity: tool,
                activity_at: Date.now(),
              });
            }
            if (record.type === "tool_execution_end") {
              touch(run, { current_tool: undefined });
            }
          },
        });
        if (run.summary.status !== "running") {
          await run.handle.dispose().catch(() => {});
          run.handle = null;
          return;
        }
      }
      // Resolves once the child's own runs have settled and it has had the
      // turn(s) that process their results; interactions auto-resolve.
      // Messages sent before the session was up come with its first prompt.
      const early = (await run.inbox?.started()) ?? [];
      if (run.summary.status !== "running" || !run.handle) {
        await run.inbox?.turnEnded(early);
        return;
      }
      await run.handle.run(
        early.length > 0
          ? `${prompt}\n\n${renderAgentMessages(early)}`
          : prompt,
      );
      if (run.summary.status !== "running") return;
      const result = {
        messages: [...run.handle.session.messages],
      };
      const error = promptResultError(result);
      if (error) throw new Error(error);
      const output = promptResultText(result);
      touch(run, {
        status: "completed",
        output,
        completed_at: Date.now(),
      });
    } catch (err) {
      if (run.summary.status !== "running") return;
      touch(run, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        completed_at: Date.now(),
      });
    } finally {
      if (held) releaseSlot();
    }
  }

  return {
    list(): AgentRunSummary[] {
      return [...runs.values()].map((run) => run.summary);
    },

    get(id: string): AgentRunSummary | null {
      return runs.get(id)?.summary ?? null;
    },

    async start(input): Promise<AgentRunSummary> {
      if (input.label !== undefined && opts.messages?.hasName(input.label)) {
        throw new Error(
          `An agent named "${input.label}" is already running in this session; pick another label.`,
        );
      }
      const where = runCwd(opts.cwd, input.cwd);
      const id = `agent-run-${randomUUID().slice(0, 8)}`;
      const run: ChildRun = {
        cwd: where.cwd,
        recipe: reviewerRecipe(opts.recipe, input.review),
        summary: {
          agent_run_id: id,
          invocation_name: input.name,
          agent_name: input.name,
          label: input.label ?? input.prompt.slice(0, 80),
          prompt: input.prompt,
          status: "running",
          started_at: Date.now(),
          last_activity_at: Date.now(),
          ...(where.shown ? { cwd: where.shown } : {}),
        },
        handle: null,
        settled: Promise.resolve(),
        onUpdate: input.onUpdate,
        ...(input.admit ? { admit: input.admit } : {}),
        waiters: [],
        blockedWaiters: [],
      };
      // Holds messages until its session is up, then gives them with its first prompt.
      const inbox = new AgentInbox(
        async (batch, deliver) => {
          for (const message of batch) {
            const text = renderAgentMessage(message);
            if (deliver === "followUp")
              await run.handle!.session.followUp(text);
            else await run.handle!.session.steer(text);
          }
        },
        { phase: "starting" },
      );
      run.inbox = inbox;
      if (opts.messages) {
        run.unregister = opts.messages.register({
          id,
          ...(input.label !== undefined ? { name: input.label } : {}),
          inbox,
          accepting: () => run.summary.status === "running",
          setStatus: (note) =>
            touch(run, {
              status_text: note.text,
              status_at: Date.now(),
              ...(note.usage ? { reported_usage: note.usage } : {}),
            }),
          setBlocked: (reason) => {
            const { blocked: _, ...rest } = run.summary;
            run.summary = rest;
            touch(run, reason === undefined ? {} : { blocked: reason });
          },
          setFailed: (reason) => touch(run, { reported_failure: reason }),
        });
      }
      // Added only once registered: a refused label leaves no run behind.
      runs.set(id, run);
      run.settled = executePrompt(run, input.prompt);
      return run.summary;
    },

    async wait(id, signal, options): Promise<AgentRunSummary> {
      const run = requireRun(id);
      if (run.summary.status !== "running") return run.summary;
      if (options?.orBlocked && run.summary.blocked !== undefined)
        return run.summary;
      if (signal?.aborted) {
        throw signal.reason ?? new Error("wait aborted");
      }
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          for (const list of [run.waiters, run.blockedWaiters]) {
            const index = list.indexOf(wake);
            if (index >= 0) list.splice(index, 1);
          }
          reject(signal?.reason ?? new Error("wait aborted"));
        };
        run.waiters.push(wake);
        if (options?.orBlocked) run.blockedWaiters.push(wake);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
      return run.summary;
    },

    async message(id: string, message: string): Promise<AgentRunSummary> {
      const run = requireRun(id);
      if (run.summary.status === "closed") {
        throw new Error(`Agent run is closed: ${id}`);
      }
      if (run.summary.status === "running") {
        // A blocked run takes this as its reply: a wait from now on waits for it again.
        const { blocked: _, ...unblocked } = run.summary;
        run.summary = unblocked;
        // Its inbox keeps this behind older messages, and holds it until the session is up.
        await run.inbox!.deliver({
          from:
            opts.messages?.nameOf(opts.parentAgentRunId ?? ROOT_AGENT) ??
            opts.parentAgentRunId ??
            ROOT_AGENT,
          fromId: opts.parentAgentRunId ?? ROOT_AGENT,
          text: message,
          deliver: "steer",
        });
        touch(run, {});
        return run.summary;
      }
      // A terminal (completed/failed/interrupted) child accepts a follow-up
      // turn on its existing session. It is claimed before anything yields, so a
      // second caller's message goes to its inbox, which holds it until that turn opens.
      touch(run, {
        status: "running" satisfies AgentRunStatus,
        completed_at: undefined,
        error: undefined,
        output: undefined,
        output_preview: undefined,
        current_tool: undefined,
        current_activity: undefined,
      });
      const resumed = run.inbox?.resume();
      run.settled = (async () => {
        await resumed;
        await executePrompt(run, message);
      })();
      return run.summary;
    },

    async interrupt(id: string): Promise<AgentRunSummary> {
      const run = requireRun(id);
      if (run.summary.status === "running") {
        touch(run, { status: "interrupted", completed_at: Date.now() });
        await run.handle?.interrupt().catch(() => {});
      }
      return run.summary;
    },

    async close(id: string): Promise<AgentRunSummary> {
      const run = requireRun(id);
      // Closed before anything yields, so a queued run that gets its slot now does not start.
      const wasOpen = run.summary.status !== "closed";
      if (wasOpen)
        touch(run, {
          status: "closed",
          completed_at: run.summary.completed_at ?? Date.now(),
        });
      await run.inbox?.close();
      if (wasOpen) await run.handle?.interrupt().catch(() => {});
      await run.handle?.dispose().catch(() => {});
      run.handle = null;
      run.unregister?.();
      await run.settled.catch(() => {});
      return run.summary;
    },

    forget(id: string): void {
      if (runs.get(id)?.summary.status === "closed") runs.delete(id);
    },

    async shutdown(): Promise<void> {
      await Promise.all(
        [...runs.values()]
          .filter((run) => run.summary.status !== "closed")
          .map((run) =>
            this.close(run.summary.agent_run_id).then(() => undefined),
          ),
      );
    },
  };
}

/** A controller for sessions whose recipe declares no subagents. */
export function inertRunController(): AgentRunController {
  return {
    list: () => [],
    get: () => null,
    async start() {
      throw new Error("This recipe declares no subagents");
    },
    async wait(id: string) {
      throw new RunNotFoundError(id);
    },
    async message(id: string) {
      throw new RunNotFoundError(id);
    },
    async interrupt(id: string) {
      throw new RunNotFoundError(id);
    },
    async close(id: string) {
      throw new RunNotFoundError(id);
    },
    async shutdown() {},
  };
}
