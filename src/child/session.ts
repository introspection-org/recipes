import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, CredentialStore, Model } from "@earendil-works/pi-ai";
import type {
  AgentSessionEvent,
  ModelRegistry,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { resolveRecipeAgentModels } from "../model-binding.js";
import { applyRecipeAgentModelConfigToModel } from "../recipe/model.js";
import { agentWithRunModel, type RecipeRunModel } from "../recipe/run-model.js";
import {
  MAX_AGENT_RUN_DEPTH,
  createDelegatedRuns,
  type AgentRunEventObserver,
} from "../agents.js";
import { autoResolveInteractions } from "../interactions.js";
import { promptResultError } from "./agent.js";
import {
  createSendMessageTool,
  type AgentInbox,
  type AgentMessageBus,
} from "./messages.js";
import type { ResolvedRecipe } from "../recipe/resolve.js";
import type { ApiLocalConfig } from "../api-bindings.js";
import type { RecipeClockOptions } from "../clock.js";
import type { MemoryContextOverride, MemoryContextSource } from "../memory.js";
import {
  createAgentSessionInternal,
  type CreateAgentSessionInternalOptions,
  type RecipeSessionHandle,
  type RecipeSessionOtelOptions,
} from "../session.js";
import { createRunProcesses } from "./run-processes.js";

export interface CreateIsolatedChildSessionOptions {
  recipe: ResolvedRecipe;
  agentName: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Where the host prepared the Python environments; see `pythonEnvironmentRoot` on the session. */
  pythonEnvironmentRoot?: string;
  /** The parent's resolved API bindings (see `apiBindings` on the session). */
  apiBindings?: ApiLocalConfig;
  credentials?: CredentialStore;
  /** Host settings the child layers its own `session` policy over. */
  settingsManager?: SettingsManager;
  memory?: MemoryContextSource;
  memoryOverride?: MemoryContextOverride;
  clock?: RecipeClockOptions;
  credentialsResolved?: boolean;
  modelOverride?: Model<Api>;
  modelFallbacks?: readonly Model<Api>[];
  /** The model and thinking level this run's caller chose (see `runModel` on the session). */
  runModel?: RecipeRunModel;
  otel?: RecipeSessionOtelOptions;
  onEvent?: (event: AgentSessionEvent) => void;
  /** The run this child serves; its own runs are attributed to it. */
  agentRunId?: string;
  /** This child's run depth. Default 1 (a child of the root session). */
  depth?: number;
  /** Observe events from runs this child starts in turn. */
  onAgentRunEvent?: AgentRunEventObserver;
  /**
   * The session's agents, this child's run id and its inbox: the child gets
   * `send_message`, and runs it starts join the same bus.
   */
  messages?: { bus: AgentMessageBus; id: string; inbox: AgentInbox };
  /**
   * Pi's model registry, when the child was bound through it: the runs this
   * child starts are bound the same way, each for its own model and provider,
   * rather than inheriting a credential store resolved for this child's.
   */
  modelRegistry?: ModelRegistry;
  /** Concurrency of the controller serving this child's own runs. */
  concurrency?: number;
  sessionFactory?: (
    options: CreateAgentSessionInternalOptions,
  ) => Promise<RecipeSessionHandle>;
}

export interface IsolatedChildSessionHandle extends RecipeSessionHandle {
  /**
   * Prompt the child and return only once its work has settled: every agent
   * run it started has finished, and the child has had a turn to process the
   * results it had not already read through the `agent` tool. The child's
   * final answer is then the last assistant message in `session.messages`.
   */
  run(prompt: string): Promise<void>;
  /** Abort the child's turn and interrupt every run it started. */
  interrupt(): Promise<void>;
}

/** Appends the run's own name to its system prompt, once, so it can sign and address messages. */
function introduceRun(messages: {
  bus: AgentMessageBus;
  id: string;
}): (resolved: string) => string {
  const line = messages.bus.introduce(messages.id);
  return (resolved) => (resolved ? `${resolved}\n\n${line}` : line);
}

/**
 * Shared child-session primitive used by both the embedded and interactive Pi
 * controllers. It owns the child's private MCP state. A child below
 * `MAX_AGENT_RUN_DEPTH` whose agent declares subagents gets its own `agent`
 * tool backed by an in-process controller; deeper children never delegate.
 */
export async function createIsolatedChildSession(
  opts: CreateIsolatedChildSessionOptions,
): Promise<IsolatedChildSessionHandle> {
  const depth = opts.depth ?? 1;
  const delegates =
    depth < MAX_AGENT_RUN_DEPTH &&
    opts.recipe.selectAgent(opts.agentName).subagents.size > 0;
  const delegated = createDelegatedRuns(opts.messages?.inbox);
  const registry = opts.modelRegistry;
  const nestedFactory: CreateIsolatedChildSessionOptions["sessionFactory"] =
    registry
      ? async (options) => {
          const agent = agentWithRunModel(
            options.recipe.selectAgent(options.agentName),
            options.runModel,
          );
          const env = options.env ?? process.env;
          const {
            models: [model, ...fallbacks],
            credentials,
          } = await resolveRecipeAgentModels({
            modelSpec: agent.modelSpec,
            fallbacks: agent.modelConfig?.fallbacks,
            env,
            modelRegistry: registry,
          });
          return (opts.sessionFactory ?? createAgentSessionInternal)({
            ...options,
            modelOverride: applyRecipeAgentModelConfigToModel(
              model!,
              agent.modelConfig,
            ),
            ...(fallbacks.length > 0 ? { modelFallbacks: fallbacks } : {}),
            credentials,
            credentialsResolved: true,
          });
        }
      : opts.sessionFactory;
  const mcpRuntimeDir = await mkdtemp(join(tmpdir(), "recipes-child-mcp-"));
  const processes = createRunProcesses(mcpRuntimeDir);
  try {
    const handle = await (opts.sessionFactory ?? createAgentSessionInternal)({
      recipe: opts.recipe,
      agentName: opts.agentName,
      cwd: opts.cwd,
      env: { ...opts.env },
      ...(opts.pythonEnvironmentRoot
        ? { pythonEnvironmentRoot: opts.pythonEnvironmentRoot }
        : {}),
      ...(opts.apiBindings ? { apiBindings: opts.apiBindings } : {}),
      ...(opts.credentials ? { credentials: opts.credentials } : {}),
      ...(opts.settingsManager
        ? { settingsManager: opts.settingsManager }
        : {}),
      ...(opts.memory ? { memory: opts.memory } : {}),
      ...(opts.memoryOverride ? { memoryOverride: opts.memoryOverride } : {}),
      ...(opts.clock ? { clock: opts.clock } : {}),
      ...(opts.credentialsResolved ? { credentialsResolved: true } : {}),
      ...(opts.modelOverride ? { modelOverride: opts.modelOverride } : {}),
      ...(opts.modelFallbacks?.length
        ? { modelFallbacks: opts.modelFallbacks }
        : {}),
      ...(opts.runModel ? { runModel: opts.runModel } : {}),
      ...(opts.otel ? { otel: opts.otel } : {}),
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
      mcpRuntimeDir,
      runProcesses: processes,
      sessionRole: "subagent",
      ...(opts.messages
        ? {
            sendMessageTool: createSendMessageTool(
              opts.messages.bus,
              opts.messages.id,
            ),
            transformSystemPrompt: introduceRun(opts.messages),
          }
        : {}),
      ...(delegates
        ? {
            agentRun: {
              id: opts.agentRunId ?? "child",
              depth,
            },
            agentToolOptions: delegated.agentToolOptions,
            ...(opts.onAgentRunEvent
              ? { onAgentRunEvent: opts.onAgentRunEvent }
              : {}),
            ...(opts.concurrency !== undefined || opts.messages
              ? {
                  inProcessRunController: {
                    ...(opts.concurrency !== undefined
                      ? { concurrency: opts.concurrency }
                      : {}),
                    ...(opts.messages ? { messages: opts.messages.bus } : {}),
                  },
                }
              : {}),
            ...(nestedFactory ? { sessionFactory: nestedFactory } : {}),
          }
        : { runController: null }),
    });
    let disposed = false;
    opts.messages?.inbox.attach({
      unread: () => handle.session.pendingMessageCount > 0,
      takeBack: () => {
        const queued = handle.session.clearQueue();
        return [...queued.steering, ...queued.followUp];
      },
    });
    return {
      ...handle,
      async run(prompt: string): Promise<void> {
        await delegated.run(handle, prompt, async (input) => {
          // Children never own the root interaction lifecycle: their asks
          // resolve internally so a child cannot strand the parent on a user.
          await autoResolveInteractions(() => handle.session.prompt(input));
          return (
            !disposed &&
            !promptResultError({ messages: handle.session.messages })
          );
        });
      },
      async interrupt(): Promise<void> {
        await Promise.all([
          Promise.resolve()
            .then(() => handle.session.abort())
            .catch(() => {}),
          delegated.interrupt(handle),
        ]);
        await processes.end();
      },
      async dispose(): Promise<void> {
        if (disposed) return;
        disposed = true;
        try {
          await handle.dispose();
        } finally {
          await processes.end();
          await rm(mcpRuntimeDir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await rm(mcpRuntimeDir, { recursive: true, force: true });
    throw error;
  }
}
