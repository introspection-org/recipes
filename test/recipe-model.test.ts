import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadValidatedRecipeAgentDefinitions,
  validateRecipeAgentDefinitions,
} from "../src/recipe/agent.js";
import {
  applyRecipeAgentModelConfigToModel,
  applyRecipeAgentPayloadPolicy,
  applyRecipeAgentModelConfigToSession,
  cloneModelForRecipe,
  mergeRecipeAgentModelConfig,
  parseRecipeAgentAiConfig,
  parseRecipeAgentModelConfig,
  RecipeModelConfigError,
} from "../src/recipe/model.js";
import {
  embeddedSessionSettings,
  mergeRecipeAgentSessionConfig,
  parseRecipeAgentSessionConfig,
  resolveContextConfig,
} from "../src/recipe/session.js";

describe("parseRecipeAgentAiConfig", () => {
  it("normalizes future Pi options without flattening nested payloads", () => {
    expect(
      parseRecipeAgentAiConfig("test", {
        model: "openrouter/anthropic/claude-sonnet-4",
        thinking_level: "max",
        options: {
          max_tokens: 4096,
          sampling_params: { min_p: 0.1 },
          websocket_connect_timeout_ms: 5000,
        },
      }),
    ).toEqual({
      name: "openrouter/anthropic/claude-sonnet-4",
      thinkingLevel: "max",
      streamOptions: {
        maxTokens: 4096,
        samplingParams: { min_p: 0.1 },
        websocketConnectTimeoutMs: 5000,
      },
    });
  });

  it("rejects mixed casing and host-owned request controls", () => {
    expect(() =>
      parseRecipeAgentAiConfig("test", { options: { maxTokens: 1 } }),
    ).toThrow(/non-snake_case/);
    expect(() =>
      parseRecipeAgentAiConfig("test", { options: { api_key: "secret" } }),
    ).toThrow(/host-owned/);
    expect(() =>
      parseRecipeAgentAiConfig("test", { options: { on_payload: true } }),
    ).toThrow(/host-owned/);
    for (const option of [
      "client",
      "bearer_token",
      "profile",
      "region",
      "project",
      "location",
      "azure_api_version",
      "azure_resource_name",
      "azure_base_url",
      "azure_deployment_name",
      "transform_headers",
    ]) {
      expect(() =>
        parseRecipeAgentAiConfig("test", {
          options: { [option]: "host binding" },
        }),
      ).toThrow(/host-owned/);
    }
  });

  it("preserves future OpenRouter routing fields without a Recipes release", () => {
    expect(
      parseRecipeAgentAiConfig("test", {
        model: "openrouter/anthropic/claude-sonnet-4",
        providers: {
          openrouter: {
            routing: {
              order: ["anthropic"],
              future_router_policy: { mode: "strict" },
            },
          },
        },
      }),
    ).toMatchObject({
      openrouter: {
        order: ["anthropic"],
        future_router_policy: { mode: "strict" },
      },
    });
  });

  it("contains transparent Anthropic context management in an object envelope", () => {
    expect(
      parseRecipeAgentAiConfig("test", {
        model: "anthropic/claude-sonnet-4",
        providers: {
          anthropic: {
            context_management: {
              edits: [{ type: "clear_tool_uses_20250919" }],
              future_policy: { mode: "strict" },
            },
          },
        },
      }),
    ).toMatchObject({
      anthropic: {
        contextManagement: {
          edits: [{ type: "clear_tool_uses_20250919" }],
          future_policy: { mode: "strict" },
        },
      },
    });

    expect(() =>
      parseRecipeAgentAiConfig("test", {
        providers: { anthropic: { context_management: "invalid" } },
      }),
    ).toThrow(/context_management: expected object/);
  });

  it("sends Anthropic thinking and output_config as authored, in place of Pi's effort markers", () => {
    const config = parseRecipeAgentAiConfig("test", {
      model: "anthropic/claude-opus-5-5",
      providers: {
        anthropic: {
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
        },
      },
    });
    expect(config).toMatchObject({
      anthropic: {
        thinking: { type: "adaptive" },
        outputConfig: { effort: "high" },
      },
    });
    const marker = {
      role: "system",
      content: [],
      output_config: { effort: "high" },
    };
    const piPayload = {
      model: "claude-opus-5-5",
      betas: [
        "claude-code-20250219",
        "mid-conversation-output-config-2026-07-01",
        "thinking-binding-controls-2026-08-01",
        "inline-tools-2026-09-15",
      ],
      thinking: {
        type: "adaptive",
        display: "summarized",
        block_binding: { prefix_mismatch_behavior: "drop_block" },
      },
      output_config: { effort: "low" },
      messages: [
        { role: "user", content: [{ type: "text", text: "q" }] },
        marker,
        { role: "assistant", content: [{ type: "text", text: "a" }] },
        { role: "user", content: [{ type: "text", text: "r" }] },
        marker,
      ],
    };
    expect(
      applyRecipeAgentPayloadPolicy(
        piPayload,
        { provider: "anthropic", api: "anthropic-messages" },
        config,
      ),
    ).toEqual({
      model: "claude-opus-5-5",
      betas: ["claude-code-20250219", "inline-tools-2026-09-15"],
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      messages: [
        { role: "user", content: [{ type: "text", text: "q" }] },
        { role: "assistant", content: [{ type: "text", text: "a" }] },
        { role: "user", content: [{ type: "text", text: "r" }] },
      ],
    });
    expect(
      applyRecipeAgentPayloadPolicy(
        piPayload,
        { provider: "openai", api: "openai-responses" },
        config,
      ),
    ).toBe(piPayload);
  });

  it("keeps Pi's effort markers when output_config sets no effort", () => {
    const config = parseRecipeAgentAiConfig("test", {
      thinking_level: "high",
      providers: {
        anthropic: { thinking: { type: "adaptive", display: "omitted" } },
      },
    });
    const marker = {
      role: "system",
      content: [],
      output_config: { effort: "high" },
    };
    expect(
      applyRecipeAgentPayloadPolicy(
        {
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: "low" },
          messages: [{ role: "user", content: [] }, marker],
        },
        { provider: "anthropic", api: "anthropic-messages" },
        config,
      ),
    ).toEqual({
      thinking: { type: "adaptive", display: "omitted" },
      output_config: { effort: "low" },
      messages: [{ role: "user", content: [] }, marker],
    });
  });

  it("sends OpenAI's reasoning as authored, in place of Pi's effort items", () => {
    const config = parseRecipeAgentAiConfig("test", {
      model: "openai/gpt-5.6-sol",
      providers: {
        openai: { reasoning: { effort: "high", summary: "detailed" } },
      },
    });
    const update = {
      type: "configuration_update",
      reasoning: { effort: "low" },
    };
    const format = {
      type: "configuration_update",
      reasoning: { effort: "low" },
      text: { format: { type: "text" } },
    };
    const piPayload = {
      model: "gpt-5.6-sol",
      reasoning: { effort: "medium", summary: "auto" },
      input: [{ role: "user", content: "q" }, update, format],
    };
    for (const api of ["openai-responses", "openai-codex-responses"]) {
      expect(
        applyRecipeAgentPayloadPolicy(
          piPayload,
          { provider: "openai", api },
          config,
        ),
      ).toEqual({
        model: "gpt-5.6-sol",
        reasoning: { effort: "high", summary: "detailed" },
        input: [{ role: "user", content: "q" }, format],
      });
    }
    expect(
      applyRecipeAgentPayloadPolicy(
        piPayload,
        { provider: "anthropic", api: "anthropic-messages" },
        config,
      ),
    ).toBe(piPayload);
  });

  it("sends Gemini's thinkingConfig as authored, in the Google SDK's config", () => {
    const config = parseRecipeAgentAiConfig("test", {
      model: "google/gemini-4-neon",
      providers: {
        google: {
          thinking_config: { thinkingLevel: "HIGH", includeThoughts: false },
        },
      },
    });
    for (const api of ["google-generative-ai", "google-vertex"]) {
      expect(
        applyRecipeAgentPayloadPolicy(
          {
            model: "gemini-4-neon",
            contents: [],
            config: {
              maxOutputTokens: 65536,
              thinkingConfig: {
                includeThoughts: true,
                thinkingLevel: "MEDIUM",
              },
            },
          },
          { provider: "google", api },
          config,
        ),
      ).toEqual({
        model: "gemini-4-neon",
        contents: [],
        config: {
          maxOutputTokens: 65536,
          thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: false },
        },
      });
    }
  });

  it("refuses an effort set both as thinking_level and in Anthropic's output_config", () => {
    expect(() =>
      parseRecipeAgentAiConfig("test", {
        thinking_level: "high",
        providers: { anthropic: { output_config: { effort: "high" } } },
      }),
    ).toThrow(
      /both ai.thinking_level and ai.providers.anthropic.output_config.effort/,
    );
    expect(() =>
      parseRecipeAgentAiConfig("test", {
        thinking_level: "high",
        providers: { openai: { reasoning: { effort: "high" } } },
      }),
    ).toThrow(
      /both ai.thinking_level and ai.providers.openai.reasoning.effort/,
    );
    expect(() =>
      parseRecipeAgentAiConfig("test", {
        thinking_level: "high",
        providers: { google: { thinking_config: { thinkingBudget: 1024 } } },
      }),
    ).toThrow(
      /both ai.thinking_level and ai.providers.google.thinking_config.thinkingBudget/,
    );
    expect(() =>
      parseRecipeAgentAiConfig("test", {
        providers: { openai: { routing: {} } },
      }),
    ).toThrow(/unsupported ai.providers.openai key\(s\): routing/);
    expect(() =>
      parseRecipeAgentAiConfig("test", {
        providers: { anthropic: { thinking: "adaptive" } },
      }),
    ).toThrow(/thinking: expected object/);
  });

  it("preserves Vercel AI Gateway routing but rejects request-scoped credentials", () => {
    expect(
      parseRecipeAgentAiConfig("test", {
        model: "vercel-ai-gateway/anthropic/claude-sonnet-5",
        providers: {
          vercel_ai_gateway: {
            routing: {
              order: ["anthropic", "bedrock"],
              only: ["anthropic", "bedrock"],
              sort: "cost",
              future_gateway_policy: { mode: "strict" },
            },
          },
        },
      }),
    ).toMatchObject({
      vercelAiGateway: {
        order: ["anthropic", "bedrock"],
        only: ["anthropic", "bedrock"],
        sort: "cost",
        future_gateway_policy: { mode: "strict" },
      },
    });

    expect(() =>
      parseRecipeAgentAiConfig("test", {
        providers: {
          vercel_ai_gateway: {
            routing: { byok: { anthropic: [{ apiKey: "secret" }] } },
          },
        },
      }),
    ).toThrow(/host-owned.*byok/);
  });
});

describe("parseRecipeAgentSessionConfig", () => {
  it("maps portable session policy onto Pi settings", () => {
    expect(
      parseRecipeAgentSessionConfig("test", {
        steering_mode: "one-at-a-time",
        follow_up_mode: "all",
        tool_execution: "sequential",
        retry: { max_retries: 4, base_delay_ms: 250 },
        compaction: { reserve_tokens: 2048 },
      }),
    ).toEqual({
      steeringMode: "one-at-a-time",
      followUpMode: "all",
      toolExecution: "sequential",
      settings: {
        steeringMode: "one-at-a-time",
        followUpMode: "all",
        retry: { maxRetries: 4, baseDelayMs: 250 },
        compaction: { reserveTokens: 2048 },
      },
    });
  });

  it("pins last-resort compaction in an embedded session that edits context, under the agent's own values", () => {
    const pinned = {
      enabled: true,
      reserveTokens: 16384,
      keepRecentTokens: 20000,
    };
    const compaction = (session: Record<string, unknown>) =>
      embeddedSessionSettings(parseRecipeAgentSessionConfig("test", session))
        ?.compaction;

    expect(compaction({ context: { editing: "files" } })).toEqual(pinned);
    expect(
      compaction({
        context: { editing: "transcript" },
        compaction: { enabled: false, reserve_tokens: 4096 },
      }),
    ).toEqual({ ...pinned, enabled: false, reserveTokens: 4096 });
    expect(compaction({ context: { meter: true } })).toBeUndefined();
    expect(
      parseRecipeAgentSessionConfig("test", { context: { editing: "files" } })
        ?.settings,
    ).toBeUndefined();
  });

  it("maps compaction model overrides and instructions", () => {
    expect(
      parseRecipeAgentSessionConfig("test", {
        compaction: {
          reserve_tokens: 16384,
          model_overrides: {
            "anthropic/claude-sonnet-4-5": { reserve_tokens: 65536 },
            "openrouter/anthropic/Claude-Sonnet-4": { keep_recent_tokens: 0 },
          },
          instructions: "Keep every open decision.",
        },
      }),
    ).toEqual({
      settings: {
        compaction: {
          reserveTokens: 16384,
          modelOverrides: {
            "anthropic/claude-sonnet-4-5": { reserveTokens: 65536 },
            "openrouter/anthropic/Claude-Sonnet-4": { keepRecentTokens: 0 },
          },
        },
      },
      compactionInstructions: "Keep every open decision.",
    });
    expect(
      parseRecipeAgentSessionConfig("test", {
        compaction: { instructions: "Keep the plan." },
      }),
    ).toEqual({ compactionInstructions: "Keep the plan." });
  });

  it("maps session.cache.warming to Pi's cacheWarming setting", () => {
    expect(
      parseRecipeAgentSessionConfig("test", {
        cache: { retention: "none", warming: "idle" },
        compaction: { keep_recent_tokens: 25000 },
      }),
    ).toEqual({
      settings: {
        compaction: { keepRecentTokens: 25000 },
        cacheWarming: "idle",
      },
      cacheRetention: "none",
    });
    for (const session of [
      { cache: { retention: "forever" } },
      { cache: { warming: "always" } },
      { cache: { ttl: 60 } },
      { compaction: { on_idle: { min_context_tokens: 1 } } },
    ]) {
      expect(() => parseRecipeAgentSessionConfig("test", session)).toThrow();
    }
  });

  it("reads max_concurrency from 1 to 32", () => {
    const parse = (max_concurrency: unknown) =>
      parseRecipeAgentSessionConfig("test", { max_concurrency });
    expect(parse(1)).toEqual({ maxConcurrency: 1 });
    expect(parse(32)).toEqual({ maxConcurrency: 32 });
    for (const limit of [0, 33, 2.5, "8", null]) {
      expect(() => parse(limit)).toThrow(/session\.max_concurrency/);
    }
  });

  it("merges inherited session policy", () => {
    expect(
      mergeRecipeAgentSessionConfig(
        {
          steeringMode: "all",
          maxConcurrency: 8,
          settings: { retry: { maxRetries: 2 } },
        },
        {
          toolExecution: "sequential",
          settings: { images: { autoResize: false } },
        },
      ),
    ).toEqual({
      steeringMode: "all",
      toolExecution: "sequential",
      maxConcurrency: 8,
      settings: {
        retry: { maxRetries: 2 },
        images: { autoResize: false },
      },
    });
  });

  it("keeps the context keys a derived agent leaves out", () => {
    const parent = parseRecipeAgentSessionConfig("parent", {
      context: { editing: "files", offload: true, meter: true },
    });
    const merged = (child: Record<string, unknown>) =>
      resolveContextConfig(
        mergeRecipeAgentSessionConfig(
          parent,
          parseRecipeAgentSessionConfig("child", { context: child }),
        )?.context,
      );

    expect(merged({ meter: false })).toEqual({
      meter: false,
      editing: "files",
      offload: { mode: "on" },
    });
    expect(merged({ offload: "off" })).toEqual({
      meter: true,
      editing: "files",
    });
    expect(resolveContextConfig(parent?.context)).toEqual({
      meter: true,
      editing: "files",
      offload: { mode: "on" },
    });
  });

  it("treats empty session policy as a no-op", () => {
    expect(parseRecipeAgentSessionConfig("test", {})).toBeUndefined();
    expect(
      parseRecipeAgentSessionConfig("test", {
        retry: {},
        compaction: {},
        images: {},
      }),
    ).toBeUndefined();
  });

  it.each([
    [{ retry: { max_retriez: 3 } }, /max_retriez/],
    [{ retry: { enabled: "yes" } }, /expected boolean/],
    [{ retry: { max_retries: 1.5 } }, /expected integer/],
    [{ retry: { provider: { timeout_ms: 0 } } }, /integer >= 1/],
    [{ compaction: { reserve_tokens: -1 } }, /integer >= 0/],
    [{ compaction: { instructions: "  " } }, /non-empty string/],
    [{ compaction: { instructions: 3 } }, /non-empty string/],
    [{ compaction: { model_overrides: [] } }, /expected object/],
    [
      { compaction: { model_overrides: { "gpt-5": { reserve_tokens: 1 } } } },
      /<provider>\/<model_id>/,
    ],
    [
      {
        compaction: { model_overrides: { "openai/gpt-5": { enabled: false } } },
      },
      /enabled/,
    ],
    [
      { compaction: { model_overrides: { "openai/gpt-5": {} } } },
      /expected reserve_tokens or keep_recent_tokens/,
    ],
    [
      {
        compaction: {
          model_overrides: { "openai/gpt-5": { reserve_tokens: -1 } },
        },
      },
      /integer >= 0/,
    ],
    [
      {
        compaction: {
          model_overrides: { "openai/gpt-5": { keep_recent_tokens: 1.5 } },
        },
      },
      /integer >= 0/,
    ],
    [{ branch_summary: {} }, /unsupported session key/],
    [{ images: { block_images: null } }, /expected boolean/],
  ] as const)(
    "rejects invalid portable session policy %#",
    (session, error) => {
      expect(() => parseRecipeAgentSessionConfig("test", session)).toThrow(
        error,
      );
    },
  );
});

describe("parseRecipeAgentModelConfig", () => {
  it("parses the full model block", () => {
    const config = parseRecipeAgentModelConfig("test", {
      name: "anthropic/claude-fable-5",
      thinking_level: "high",
      temperature: 0.4,
      max_tokens: 4096,
      cache_retention: "long",
      timeout_ms: 30000,
      max_retries: 3,
      max_retry_delay_ms: 10000,
      providers: {
        openrouter: { routing: { sort: "throughput", zdr: true } },
        anthropic: { betas: ["context-1m-2025-08-07"] },
      },
    });

    expect(config).toEqual({
      name: "anthropic/claude-fable-5",
      thinkingLevel: "high",
      streamOptions: {
        temperature: 0.4,
        maxTokens: 4096,
        cacheRetention: "long",
        timeoutMs: 30000,
        maxRetries: 3,
        maxRetryDelayMs: 10000,
      },
      openrouter: { sort: "throughput", zdr: true },
      anthropic: { betas: ["context-1m-2025-08-07"] },
    });
  });

  it("rejects non-canonical thinking-level aliases", () => {
    expect(() =>
      parseRecipeAgentModelConfig("test", { thinkingLevel: "low" }),
    ).toThrow(/unsupported model key/);
    expect(() =>
      parseRecipeAgentModelConfig("test", { reasoning_effort: "high" }),
    ).toThrow(/unsupported model key/);
  });

  it("rejects unknown keys and invalid values", () => {
    expect(() =>
      parseRecipeAgentModelConfig("test", { cache_rention: "long" }),
    ).toThrow(RecipeModelConfigError);
    expect(() =>
      parseRecipeAgentModelConfig("test", { temperature: "hot" }),
    ).toThrow(/temperature/);
    expect(() => parseRecipeAgentModelConfig("test", "gpt")).toThrow(
      /expected object/,
    );
  });

  it("returns undefined for an absent block", () => {
    expect(parseRecipeAgentModelConfig("test", undefined)).toBeUndefined();
  });
});

describe("mergeRecipeAgentModelConfig", () => {
  it("resets inherited tuning when model identity changes", () => {
    const merged = mergeRecipeAgentModelConfig(
      {
        name: "openai/gpt-5.5",
        streamOptions: { temperature: 0.2, maxTokens: 1024 },
        anthropic: { betas: ["a"] },
      },
      {
        name: "anthropic/claude-fable-5",
        streamOptions: { temperature: 0.7 },
        openrouter: { sort: "price" },
      },
    );

    expect(merged).toEqual({
      name: "anthropic/claude-fable-5",
      streamOptions: { temperature: 0.7 },
      openrouter: { sort: "price" },
    });
  });

  it("merges sections when the child omits model identity", () => {
    expect(
      mergeRecipeAgentModelConfig(
        {
          name: "anthropic/claude-fable-5",
          streamOptions: { temperature: 0.2, maxTokens: 1024 },
        },
        { streamOptions: { temperature: 0.7 } },
      ),
    ).toEqual({
      name: "anthropic/claude-fable-5",
      streamOptions: { temperature: 0.7, maxTokens: 1024 },
    });
  });

  it("passes through one-sided configs", () => {
    const only = { name: "openai/gpt-5.5" };
    expect(mergeRecipeAgentModelConfig(only, undefined)).toBe(only);
    expect(mergeRecipeAgentModelConfig(undefined, only)).toBe(only);
  });
});

describe("applyRecipeAgentModelConfigToModel", () => {
  it("applies configuration to a session-local model clone", () => {
    const shared = {
      provider: "anthropic",
      id: "claude",
      headers: { existing: "yes" },
      compat: { supportsStore: true },
    } as any;
    const local = cloneModelForRecipe(shared);
    applyRecipeAgentModelConfigToModel(local, {
      anthropic: { betas: ["context-1m"] },
    });

    expect(local).not.toBe(shared);
    expect(local.headers).not.toBe(shared.headers);
    expect(shared.headers).toEqual({ existing: "yes" });
    expect(shared.compat).toEqual({ supportsStore: true });
  });

  it("applies routing and merges anthropic beta headers", () => {
    const model = {
      headers: { "anthropic-beta": "existing" },
    } as never;
    const applied = applyRecipeAgentModelConfigToModel(model, {
      openrouter: { sort: "throughput" },
      anthropic: { betas: ["new-beta"] },
    }) as {
      compat?: Record<string, unknown>;
      headers?: Record<string, string>;
    };

    expect(applied.compat?.openRouterRouting).toEqual({ sort: "throughput" });
    expect(applied.headers?.["anthropic-beta"]).toBe("existing,new-beta");
  });

  it("keeps the betas pi-ai adds for the model itself", () => {
    const model = {
      compat: {
        supportsMidConvoEffort: true,
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolChanges: true,
      },
    } as never;
    const applied = applyRecipeAgentModelConfigToModel(model, {
      anthropic: { betas: ["context-management-2025-06-27"] },
    }) as { headers?: Record<string, string> };

    expect(applied.headers?.["anthropic-beta"]?.split(",")).toEqual([
      "mid-conversation-output-config-2026-07-01",
      "thinking-binding-controls-2026-08-01",
      "inline-tools-2026-09-15",
      "context-management-2025-06-27",
    ]);
  });
});

describe("applyRecipeAgentModelConfigToSession", () => {
  it("forwards future AI options to Pi without enumerating them", () => {
    const baseStreamFunction = vi.fn(() => "stream");
    const session = {
      agent: { streamFunction: baseStreamFunction },
    } as any;
    applyRecipeAgentModelConfigToSession(session, {
      streamOptions: {
        futureOption: "enabled",
        samplingParams: { future_wire_option: true },
      },
    });

    const model = {} as any;
    const context = {} as any;
    expect(
      session.agent.streamFunction(model, context, { temperature: 0.2 }),
    ).toBe("stream");
    expect(baseStreamFunction).toHaveBeenCalledWith(model, context, {
      temperature: 0.2,
      futureOption: "enabled",
      samplingParams: { future_wire_option: true },
    });
  });

  it("injects Vercel gateway routing into only Vercel request payloads", async () => {
    const previousOnPayload = vi.fn((payload) => ({
      ...(payload as Record<string, unknown>),
      extensionApplied: true,
    }));
    const session = {
      agent: {
        streamFunction: vi.fn(),
        onPayload: previousOnPayload,
      },
    } as any;
    applyRecipeAgentModelConfigToSession(session, {
      vercelAiGateway: {
        order: ["anthropic", "bedrock"],
        sort: "cost",
        future_gateway_policy: { mode: "strict" },
      },
    });

    const original = {
      providerOptions: { gateway: { caching: "auto" }, existing: true },
    };
    await expect(
      session.agent.onPayload(original, { provider: "vercel-ai-gateway" }),
    ).resolves.toEqual({
      providerOptions: {
        existing: true,
        gateway: {
          caching: "auto",
          order: ["anthropic", "bedrock"],
          sort: "cost",
          future_gateway_policy: { mode: "strict" },
        },
      },
      extensionApplied: true,
    });
    expect(previousOnPayload).toHaveBeenCalledOnce();

    await expect(
      session.agent.onPayload(original, { provider: "anthropic" }),
    ).resolves.toEqual({ ...original, extensionApplied: true });
  });
});

describe("recipe agent model config loading", () => {
  let recipeDir: string;

  beforeEach(() => {
    recipeDir = mkdtempSync(join(tmpdir(), "recipes-model-"));
    writeFileSync(
      join(recipeDir, "package.json"),
      JSON.stringify({
        name: "model-recipe",
        version: "0.0.1",
        pi: { agents: ["agents/*.yaml"] },
      }),
    );
    mkdirSync(join(recipeDir, "agents"));
  });

  afterEach(() => {
    rmSync(recipeDir, { recursive: true, force: true });
  });

  it("starts fresh model config when identity changes across the from chain", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "description: base",
        "model:",
        "  name: openai/gpt-5.5",
        "  temperature: 0.2",
        "  providers:",
        "    anthropic:",
        "      betas: [interleaved-thinking]",
      ].join("\n"),
    );
    writeFileSync(
      join(recipeDir, "agents", "sweep.yaml"),
      [
        "name: sweep",
        "from: agent",
        "description: sweep",
        "model:",
        "  name: anthropic/claude-fable-5",
        "  thinking_level: high",
      ].join("\n"),
    );

    const definitions =
      loadValidatedRecipeAgentDefinitions(recipeDir).definitions;
    const sweep = definitions.get("sweep");

    expect(sweep?.model).toEqual({
      name: "anthropic/claude-fable-5",
      thinkingLevel: "high",
    });
    expect(sweep?.modelConfig).toEqual({
      name: "anthropic/claude-fable-5",
      thinkingLevel: "high",
    });
  });

  it("refuses an agent whose from: base sets a provider effort its own thinking_level would contradict", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "description: base",
        "ai:",
        "  model: openai/gpt-5.5",
        "  providers:",
        "    openai:",
        "      reasoning: { effort: high }",
      ].join("\n"),
    );
    writeFileSync(
      join(recipeDir, "agents", "sweep.yaml"),
      [
        "name: sweep",
        "from: agent",
        "description: sweep",
        "ai:",
        "  thinking_level: low",
      ].join("\n"),
    );

    const { definitions, findings } =
      loadValidatedRecipeAgentDefinitions(recipeDir);

    expect(definitions.has("agent")).toBe(true);
    expect(definitions.has("sweep")).toBe(false);
    expect(findings).toContainEqual(
      expect.objectContaining({
        agentName: "sweep",
        field: "from",
        message: expect.stringMatching(
          /both ai.thinking_level and ai.providers.openai.reasoning.effort/,
        ),
      }),
    );
  });

  it("applies session.cache.retention as the request option and reads the deprecated spelling as it", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      "name: agent\nai:\n  model: openai/gpt-5.5\n  options:\n    cache_retention: long\n    max_tokens: 10\n",
    );
    writeFileSync(
      join(recipeDir, "agents", "child.yaml"),
      "name: child\nfrom: agent\nai:\n  model: anthropic/claude-fable-5\n",
    );
    writeFileSync(
      join(recipeDir, "agents", "short.yaml"),
      "name: short\nfrom: agent\nsession:\n  cache:\n    retention: short\n",
    );
    const { definitions, findings } =
      loadValidatedRecipeAgentDefinitions(recipeDir);
    expect(findings).toEqual([]);
    expect(definitions.get("agent")?.sessionConfig?.cacheRetention).toBe(
      "long",
    );
    expect(definitions.get("agent")?.modelConfig?.streamOptions).toEqual({
      maxTokens: 10,
      cacheRetention: "long",
    });
    // A child that names its own model keeps the inherited session policy.
    expect(definitions.get("child")?.modelConfig?.streamOptions).toEqual({
      cacheRetention: "long",
    });
    expect(
      definitions.get("short")?.modelConfig?.streamOptions?.cacheRetention,
    ).toBe("short");

    writeFileSync(
      join(recipeDir, "agents", "short.yaml"),
      "name: short\nai:\n  model: openai/gpt-5.5\n  options:\n    cache_retention: long\nsession:\n  cache:\n    retention: short\n",
    );
    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("cannot declare both"),
      }),
    ]);
  });

  it("reads phases, inherits them through from, and rejects a malformed list", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      "name: agent\nmodel:\n  name: openai/gpt-5.5\nphases: [build, improve]\n",
    );
    writeFileSync(
      join(recipeDir, "agents", "child.yaml"),
      "name: child\nfrom: agent\n",
    );
    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([]);
    const definitions =
      loadValidatedRecipeAgentDefinitions(recipeDir).definitions;
    expect(definitions.get("agent")?.phases).toEqual(["build", "improve"]);
    expect(definitions.get("agent")?.declaredFields).toContain("phases");
    expect(definitions.get("child")?.phases).toEqual(["build", "improve"]);

    writeFileSync(
      join(recipeDir, "agents", "child.yaml"),
      "name: child\nfrom: agent\nphases: [build, build]\n",
    );
    expect(
      validateRecipeAgentDefinitions(recipeDir).map(
        (finding) => finding.message,
      ),
    ).toEqual([
      expect.stringContaining("phases must not contain duplicate entries"),
    ]);
  });

  it("reads phases that list their skills beside phases matched by prefix", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "model:",
        "  name: openai/gpt-5.5",
        "phases:",
        "  - name: check",
        "    skills: [ar-connect, ar-scan]",
        "  - improve",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(recipeDir, "agents", "child.yaml"),
      "name: child\nfrom: agent\n",
    );
    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([]);
    const definitions =
      loadValidatedRecipeAgentDefinitions(recipeDir).definitions;
    expect(definitions.get("agent")?.phases).toEqual(["check", "improve"]);
    expect(definitions.get("agent")?.phaseSkills).toEqual({
      check: ["ar-connect", "ar-scan"],
    });
    expect(definitions.get("child")?.phaseSkills).toEqual({
      check: ["ar-connect", "ar-scan"],
    });

    // A child's phases replace its parent's, the skills they list included.
    writeFileSync(
      join(recipeDir, "agents", "child.yaml"),
      "name: child\nfrom: agent\nphases: [build]\n",
    );
    const replaced =
      loadValidatedRecipeAgentDefinitions(recipeDir).definitions.get("child");
    expect(replaced?.phases).toEqual(["build"]);
    expect(replaced?.phaseSkills).toBeUndefined();

    for (const [phases, message] of [
      ["[{name: check}]", "phases must be an array of phase names"],
      ["[{name: check, skills: []}]", "phases must be an array of phase names"],
      [
        "[{name: check, skills: [a], extra: 1}]",
        "phases must be an array of phase names",
      ],
      [
        "[{name: a, skills: [x]}, {name: b, skills: [x]}]",
        "more than one phase",
      ],
      ["[{name: a, skills: [x]}, a]", "duplicate entries"],
    ] as const) {
      writeFileSync(
        join(recipeDir, "agents", "child.yaml"),
        `name: child\nfrom: agent\nphases: ${phases}\n`,
      );
      expect(
        validateRecipeAgentDefinitions(recipeDir).map(
          (finding) => finding.message,
        ),
        phases,
      ).toEqual([expect.stringContaining(message)]);
    }
  });

  it("accepts the minimal explicitly named agent", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      "name: agent\nmodel:\n  name: openai/gpt-5.5\n",
    );

    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([]);
    expect(
      loadValidatedRecipeAgentDefinitions(recipeDir).definitions.get("agent"),
    ).toMatchObject({
      name: "agent",
      tools: [],
      skills: [],
      subagents: [],
    });
  });

  it("loads the preferred ai and session blocks", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "ai:",
        "  model: openai/gpt-5.5",
        "  thinking_level: high",
        "  options:",
        "    max_tokens: 2048",
        "session:",
        "  steering_mode: all",
        "  tool_execution: sequential",
      ].join("\n"),
    );

    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([]);
    expect(
      loadValidatedRecipeAgentDefinitions(recipeDir).definitions.get("agent"),
    ).toMatchObject({
      model: { name: "openai/gpt-5.5", thinkingLevel: "high" },
      modelConfig: { streamOptions: { maxTokens: 2048 } },
      sessionConfig: {
        steeringMode: "all",
        toolExecution: "sequential",
      },
    });
  });

  it("inherits ai and session settings into child agents", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "ai:",
        "  model: anthropic/claude-sonnet-4-6",
        "  options:",
        "    max_tokens: 4096",
        "session:",
        "  retry:",
        "    enabled: true",
        "    max_retries: 2",
      ].join("\n"),
    );
    writeFileSync(
      join(recipeDir, "agents", "reviewer.yaml"),
      [
        "name: reviewer",
        "from: agent",
        "ai:",
        "  thinking_level: high",
        "session:",
        "  retry:",
        "    max_retries: 5",
        "  tool_execution: sequential",
      ].join("\n"),
    );

    const reviewer =
      loadValidatedRecipeAgentDefinitions(recipeDir).definitions.get(
        "reviewer",
      );
    expect(reviewer).toMatchObject({
      modelConfig: {
        name: "anthropic/claude-sonnet-4-6",
        thinkingLevel: "high",
        streamOptions: { maxTokens: 4096 },
      },
      sessionConfig: {
        toolExecution: "sequential",
        settings: { retry: { enabled: true, maxRetries: 5 } },
      },
    });
  });

  it("rejects declaring legacy model and ai together", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "model:",
        "  name: openai/gpt-5.5",
        "ai:",
        "  model: openai/gpt-5.5",
      ].join("\n"),
    );

    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(/both model and ai/),
      }),
    ]);
  });

  it("rejects the unshipped runtime spelling instead of creating an alias", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "ai:",
        "  model: openai/gpt-5.5",
        "runtime:",
        "  tool_execution: parallel",
      ].join("\n"),
    );

    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/runtime/) }),
    ]);
  });

  it.each(["append", "replace"] as const)(
    "accepts explicitly blank %s system instructions",
    (mode) => {
      writeFileSync(
        join(recipeDir, "agents", "agent.yaml"),
        [
          "name: agent",
          "model:",
          "  name: openai/gpt-5.5",
          "system_instructions:",
          `  mode: ${mode}`,
          "  content: '   '",
        ].join("\n"),
      );

      expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([]);
      expect(
        loadValidatedRecipeAgentDefinitions(recipeDir).definitions.get("agent")
          ?.systemInstructions,
      ).toEqual({ mode, content: "" });
    },
  );

  it("rejects legacy agent instruction keys", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "model:",
        "  name: openai/gpt-5.5",
        "systemInstructions:",
        "  content: legacy",
        "prompt: legacy",
      ].join("\n"),
    );

    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([
      expect.objectContaining({
        agentName: "agent",
        field: "file",
        message: expect.stringMatching(
          /unsupported key\(s\): .*prompt.*systemInstructions|unsupported key\(s\): .*systemInstructions.*prompt/,
        ),
      }),
    ]);
  });

  it.each([
    ["name", "name: 42"],
    ["from", "from: []"],
    ["description", "description: {}"],
    ["tools", "tools: [read, 42]"],
    ["skills", "skills: missing"],
    ["subagents", "subagents: ['']"],
    ["extensions", "extensions:\n  include: [42]"],
    [
      "system instructions",
      "system_instructions:\n  mode: invalid\n  content: Test",
    ],
  ])("rejects malformed present %s fields", (_label, fieldYaml) => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        ...(_label === "name" ? [] : ["name: agent"]),
        "model:",
        "  name: openai/gpt-5.5",
        fieldYaml,
      ].join("\n"),
    );

    expect(validateRecipeAgentDefinitions(recipeDir)).toEqual([
      expect.objectContaining({
        agentName: "agent",
        field: "file",
      }),
    ]);
  });

  it("excludes invalid files from the parsed graph and returns their diagnostics", () => {
    writeFileSync(
      join(recipeDir, "agents", "agent.yaml"),
      [
        "name: agent",
        "description: ok",
        "model:",
        "  name: openai/gpt-5.5",
      ].join("\n"),
    );
    writeFileSync(
      join(recipeDir, "agents", "broken.yaml"),
      ["name: broken", "description: bad", "model:", "  temprature: 1"].join(
        "\n",
      ),
    );

    const result = loadValidatedRecipeAgentDefinitions(recipeDir);
    const definitions = result.definitions;

    expect(definitions.has("agent")).toBe(true);
    expect(definitions.has("broken")).toBe(false);
    expect(
      result.findings.some(
        (finding) => finding.field === "file" && finding.agentName === "broken",
      ),
    ).toBe(true);
  });
});
