import type { CredentialStore } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { AgentRunEventObserver } from "../agents.js";
import type { AgentInbox, AgentMessageBus } from "./messages.js";
import {
  createIsolatedChildSession,
  type IsolatedChildSessionHandle,
} from "./session.js";
import { resolveRecipeAgentModels } from "../model-binding.js";
import { applyRecipeAgentModelConfigToModel } from "../recipe/model.js";
import { agentWithRunModel, type RecipeRunModel } from "../recipe/run-model.js";
import { type ResolvedRecipe } from "../recipe/resolve.js";

export interface CreateRecipeChildAgentRunnerOptions {
  /** Immutable Recipe graph shared with the root Pi session. */
  recipe: ResolvedRecipe;
  workspaceDir: string;
  agentName: string;
  /** The model and thinking level this run's caller chose, one its agent allows. */
  runModel?: RecipeRunModel;
  env?: NodeJS.ProcessEnv;
  credentials?: CredentialStore;
  modelRegistry?: ModelRegistry;
  /** Observe the child's canonical Pi session events. */
  onEvent?: (event: AgentSessionEvent) => void;
  /** The run this child serves; runs it starts in turn are attributed to it. */
  agentRunId?: string;
  /** Observe events from runs this child starts in turn. */
  onAgentRunEvent?: AgentRunEventObserver;
  /** The session's agents, this run's id and its inbox; see `createIsolatedChildSession`. */
  messages?: { bus: AgentMessageBus; id: string; inbox: AgentInbox };
  onAssistantMessage?: (text: string, stream: "delta" | "final") => void;
  onToolEvent?: (event: RecipeChildToolEvent) => void;
}

export interface RecipeChildAgentRunner {
  start(): Promise<void>;
  prompt(prompt: string): Promise<string>;
  steer(message: string): Promise<void>;
  /** Queue a message the child takes once it finishes its current work. */
  followUp(message: string): Promise<void>;
  cancel(): Promise<void>;
  shutdown(): Promise<void>;
}

export type CreateRecipeChildAgentRunner = (
  opts: CreateRecipeChildAgentRunnerOptions,
) => RecipeChildAgentRunner;

export type RecipeChildToolEvent =
  | {
      type: "start";
      id: string;
      name: string;
      args: unknown;
    }
  | {
      type: "update";
      id: string;
      name: string;
      args: unknown;
      partialResult: unknown;
    }
  | {
      type: "end";
      id: string;
      name: string;
      args: unknown;
      result: unknown;
      isError: boolean;
    };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const record = asRecord(part);
      return record?.type === "text" && typeof record.text === "string"
        ? record.text
        : "";
    })
    .filter(Boolean)
    .join("\n");
}

function latestAssistantMessage(
  result: unknown,
): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  const messages = Array.isArray(record.messages) ? record.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = asRecord(messages[index]);
    if (!message) continue;
    if (!message.role || message.role === "assistant") return message;
  }
  return null;
}

/** Return a terminal provider/session failure that Pi recorded as a message. */
export function promptResultError(result: unknown): string | null {
  const message = latestAssistantMessage(result);
  const stopReason = message?.stopReason;
  if (stopReason !== "error" && stopReason !== "aborted") return null;
  const errorMessage = message?.errorMessage;
  if (typeof errorMessage === "string" && errorMessage.trim()) {
    return errorMessage.trim();
  }
  return stopReason === "aborted"
    ? "Child agent model request was aborted"
    : "Child agent model request failed";
}

export function promptResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const record = result as Record<string, unknown>;
  if (typeof record.output === "string") return record.output;
  const messages = Array.isArray(record.messages) ? record.messages : [];
  // The answer is the last turn's: stop at the prompt that opened it, so an
  // empty last turn never reports an earlier turn's text.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = asRecord(messages[index]);
    if (!message) continue;
    if (message.role === "user") break;
    if (message.role && message.role !== "assistant") continue;
    const text = contentText(message.content).trim();
    if (text) return text;
  }
  return "";
}

function messageFromEvent(
  event: AgentSessionEvent,
): Record<string, unknown> | null {
  const record = asRecord(event);
  const direct = asRecord(record?.message);
  if (direct) return direct;
  const assistantEvent = asRecord(record?.assistantMessageEvent);
  return asRecord(assistantEvent?.partial);
}

class RecipeChildAgentSessionRunner implements RecipeChildAgentRunner {
  private session: AgentSession | null = null;
  private handle: IsolatedChildSessionHandle | null = null;
  private assistantStreamedText = false;

  constructor(private readonly opts: CreateRecipeChildAgentRunnerOptions) {}

  private emitAssistantText(text: string, stream: "delta" | "final"): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.opts.onAssistantMessage?.(trimmed, stream);
    if (stream === "delta") this.assistantStreamedText = true;
  }

  private handleSessionEvent(event: AgentSessionEvent): void {
    this.opts.onEvent?.(event);
    const record = asRecord(event);
    const message = messageFromEvent(event);
    const role = typeof message?.role === "string" ? message.role : undefined;

    if (record?.type === "tool_execution_start") {
      this.opts.onToolEvent?.({
        type: "start",
        id: String(record.toolCallId ?? ""),
        name: String(record.toolName ?? ""),
        args: record.args,
      });
      return;
    }

    if (record?.type === "tool_execution_update") {
      this.opts.onToolEvent?.({
        type: "update",
        id: String(record.toolCallId ?? ""),
        name: String(record.toolName ?? ""),
        args: record.args,
        partialResult: record.partialResult,
      });
      return;
    }

    if (record?.type === "tool_execution_end") {
      this.opts.onToolEvent?.({
        type: "end",
        id: String(record.toolCallId ?? ""),
        name: String(record.toolName ?? ""),
        args: record.args,
        result: record.result,
        isError: record.isError === true,
      });
      return;
    }

    if (record?.type === "message_start" && role === "assistant") {
      this.assistantStreamedText = false;
    }

    const assistantEvent = asRecord(record?.assistantMessageEvent);
    if (
      role === "assistant" &&
      record?.type === "message_update" &&
      assistantEvent?.type === "text_delta" &&
      typeof assistantEvent.delta === "string"
    ) {
      this.emitAssistantText(assistantEvent.delta, "delta");
      return;
    }

    if (
      role === "assistant" &&
      record?.type === "message_end" &&
      !this.assistantStreamedText
    ) {
      this.emitAssistantText(contentText(message?.content), "final");
    }
  }

  async start(): Promise<void> {
    if (this.session) return;

    // The caller's model leads, and the agent's `ai.fallbacks` still follow it.
    const resolved = agentWithRunModel(
      this.opts.recipe.selectAgent(this.opts.agentName),
      this.opts.runModel,
    );
    const {
      models: [first, ...fallbacks],
      credentials,
    } = await resolveRecipeAgentModels({
      modelSpec: resolved.modelSpec,
      fallbacks: resolved.modelConfig?.fallbacks,
      env: this.opts.env ?? process.env,
      ...(this.opts.credentials ? { credentials: this.opts.credentials } : {}),
      ...(this.opts.modelRegistry
        ? { modelRegistry: this.opts.modelRegistry }
        : {}),
    });
    const model = applyRecipeAgentModelConfigToModel(
      first!,
      resolved.modelConfig,
    );
    this.handle = await createIsolatedChildSession({
      recipe: this.opts.recipe,
      agentName: resolved.name,
      cwd: this.opts.workspaceDir,
      env: this.opts.env ?? process.env,
      credentials,
      credentialsResolved: true,
      modelOverride: model,
      ...(fallbacks.length > 0 ? { modelFallbacks: fallbacks } : {}),
      ...(this.opts.runModel ? { runModel: this.opts.runModel } : {}),
      onEvent: (event) => this.handleSessionEvent(event),
      ...(this.opts.agentRunId ? { agentRunId: this.opts.agentRunId } : {}),
      ...(this.opts.modelRegistry
        ? { modelRegistry: this.opts.modelRegistry }
        : {}),
      ...(this.opts.onAgentRunEvent
        ? { onAgentRunEvent: this.opts.onAgentRunEvent }
        : {}),
      ...(this.opts.messages ? { messages: this.opts.messages } : {}),
    });
    this.session = this.handle.session;
  }

  async prompt(prompt: string): Promise<string> {
    await this.start();
    if (!this.session || !this.handle) {
      throw new Error("Background agent did not start");
    }
    // Resolves once runs the child started have settled and it has processed
    // them. Its approval tools resolve internally so it cannot open UI or
    // strand itself waiting for the root user.
    await this.handle.run(prompt);
    const result = { messages: [...this.session.messages] };
    const error = promptResultError(result);
    if (error) throw new Error(error);
    return promptResultText(result);
  }

  async steer(message: string): Promise<void> {
    await this.start();
    if (!this.session) throw new Error("Background agent did not start");
    await this.session.steer(message);
  }

  async followUp(message: string): Promise<void> {
    await this.start();
    if (!this.session) throw new Error("Background agent did not start");
    await this.session.followUp(message);
  }

  async cancel(): Promise<void> {
    await this.handle?.interrupt();
  }

  async shutdown(): Promise<void> {
    await this.handle?.dispose();
    this.handle = null;
    this.session = null;
  }
}

export function createRecipeChildAgentRunner(
  opts: CreateRecipeChildAgentRunnerOptions,
): RecipeChildAgentRunner {
  return new RecipeChildAgentSessionRunner(opts);
}
