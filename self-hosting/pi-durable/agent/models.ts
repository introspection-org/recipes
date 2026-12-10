/**
 * The agent's models: the providers a host has credentials for, and the one
 * model every session records, `router/auto`, a virtual model that routes each
 * request to the configured primary and falls back when it fails.
 *
 * The routing follows Pi's virtual models (`VirtualModelDefinition` in
 * `pi-coding-agent`): a request after a user message goes to the primary; a
 * tool follow-up stays on the model that handled the turn; a request whose
 * model fails before answering goes to the fallback. `pi-durable` has no
 * routing step of its own, so the router is a provider whose stream picks the
 * physical model, and each response records the model that answered.
 */
import {
  lazyStream,
  type ApiKeyCredential,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type {
  Models,
  MutableModels,
  Provider,
} from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { vercelAIGatewayProvider } from "@earendil-works/pi-ai/providers/vercel-ai-gateway";

/** A model by provider id and model id, written `provider/model`. */
export interface ModelRef {
  provider: string;
  modelId: string;
}

/** A provider and the credential it calls with; none for a provider that needs none. */
export interface ProviderSetup {
  provider: Provider;
  credential?: ApiKeyCredential;
  /** The model this provider answers with when `AGENT_MODEL` names none. */
  defaultModel?: string;
  /** The fallback beside `defaultModel`, when `AGENT_FALLBACK_MODEL` names none. */
  defaultFallback?: string;
}

export interface ModelConfig {
  providers: ProviderSetup[];
  primary: ModelRef;
  /** Answers when the primary fails before answering. */
  fallback?: ModelRef;
}

/** What every session records: the router, which picks the physical model per request. */
export const ROUTER: ModelRef = { provider: "router", modelId: "auto" };

/** Parse `provider/model`; the model id may itself contain `/`, as gateway ids do. */
export function parseModelRef(text: string): ModelRef {
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1)
    throw new Error(`Not a model: ${text}. Write it as provider/model.`);
  return { provider: text.slice(0, slash), modelId: text.slice(slash + 1) };
}

export const formatModelRef = (ref: ModelRef) =>
  `${ref.provider}/${ref.modelId}`;

/**
 * The model config a host's environment describes: `AGENT_MODEL` and
 * `AGENT_FALLBACK_MODEL` as `provider/model`. Unset, the primary is the
 * default model of the first provider with a credential.
 */
export function modelConfig(
  providers: ProviderSetup[],
  env: { AGENT_MODEL?: string; AGENT_FALLBACK_MODEL?: string },
  missing: string,
): ModelConfig {
  let fallback = env.AGENT_FALLBACK_MODEL
    ? parseModelRef(env.AGENT_FALLBACK_MODEL)
    : undefined;
  let primary: ModelRef | undefined;
  if (env.AGENT_MODEL) primary = parseModelRef(env.AGENT_MODEL);
  else {
    const first = providers.find((setup) => setup.defaultModel);
    if (first?.defaultModel)
      primary = { provider: first.provider.id, modelId: first.defaultModel };
    // A provider's own fallback goes with its own default, never with a model you named.
    if (first?.defaultFallback && !fallback)
      fallback = {
        provider: first.provider.id,
        modelId: first.defaultFallback,
      };
  }
  if (!primary) throw new Error(`No model: set ${missing}, or AGENT_MODEL`);
  for (const ref of [primary, fallback]) {
    if (ref && !providers.some((setup) => setup.provider.id === ref.provider))
      throw new Error(
        `${formatModelRef(ref)}: no ${ref.provider} provider is configured`,
      );
  }
  return { providers, primary, fallback };
}

/** Anthropic directly. Deployments made before the gateways used it, and their sessions still name it. */
export function anthropicDirect(key: string | undefined): ProviderSetup[] {
  if (!key) return [];
  return [
    {
      provider: anthropicProvider(),
      credential: { type: "api_key", key },
      defaultModel: "claude-sonnet-5-5",
    },
  ];
}

/**
 * Vercel AI Gateway, for the Vercel and Node hosts. `key` is an AI Gateway API
 * key or a Vercel OIDC token: the deployment's on Vercel, the one `vercel env
 * pull` writes locally.
 */
export function vercelAIGateway(key: string | undefined): ProviderSetup[] {
  if (!key) return [];
  return [
    {
      provider: vercelAIGatewayProvider(),
      credential: { type: "api_key", key },
      // Both free on AI Gateway's free tier; set AGENT_MODEL for a stronger model.
      defaultModel: "nvidia/nemotron-3.5-lightning-free",
      defaultFallback: "recursive/flint-v1.1",
    },
  ];
}

export interface CloudflareGatewayEnv {
  CLOUDFLARE_API_KEY?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_GATEWAY_ID?: string;
}

/**
 * Cloudflare AI Gateway, for the Cloudflare host. The account and gateway ids
 * travel on the credential, since a Worker's variables are its `env`, not
 * `process.env`.
 */
export function cloudflareAIGateway(
  env: CloudflareGatewayEnv,
): ProviderSetup[] {
  if (!env.CLOUDFLARE_API_KEY || !env.CLOUDFLARE_ACCOUNT_ID) return [];
  return [
    {
      provider: cloudflareAIGatewayProvider(),
      // Cheap, from two vendors, so one outage does not take both; set AGENT_MODEL for a stronger model.
      defaultModel: "gpt-5.4-nano",
      defaultFallback: "claude-haiku-5-5",
      credential: {
        type: "api_key",
        key: env.CLOUDFLARE_API_KEY,
        env: {
          CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
          // Cloudflare gives every account a gateway named `default`.
          CLOUDFLARE_GATEWAY_ID: env.CLOUDFLARE_GATEWAY_ID || "default",
        },
      },
    },
  ];
}

/** The models to try for one request, in order. */
function route(config: ModelConfig, context: Context): ModelRef[] {
  const chain = config.fallback
    ? [config.primary, config.fallback]
    : [config.primary];
  if (context.messages.at(-1)?.role === "user") return chain;
  // A tool follow-up stays on the model that handled the turn.
  const previous = context.messages.findLast(
    (message): message is AssistantMessage =>
      message.role === "assistant" &&
      message.stopReason !== "error" &&
      message.stopReason !== "aborted",
  );
  const sticky = chain.findIndex(
    (ref) =>
      ref.provider === previous?.provider && ref.modelId === previous?.model,
  );
  return sticky > 0 ? chain.slice(sticky) : chain;
}

function routerProvider(models: Models, config: ModelConfig): Provider {
  const primary = models.getModel(
    config.primary.provider,
    config.primary.modelId,
  );
  const auto: Model<"router"> = {
    id: ROUTER.modelId,
    name: "Primary, then fallback",
    api: "router",
    provider: ROUTER.provider,
    baseUrl: "",
    reasoning: primary?.reasoning ?? false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: primary?.contextWindow ?? 0,
    maxTokens: primary?.maxTokens ?? 0,
  };

  async function* routed(
    context: Context,
    options: SimpleStreamOptions | undefined,
  ): AsyncIterable<AssistantMessageEvent> {
    const chain = route(config, context);
    // The router's own auth resolved to nothing: each model resolves its provider's.
    const {
      apiKey: _apiKey,
      headers: _headers,
      env: _env,
      ...rest
    } = (options ?? {}) as SimpleStreamOptions & { env?: unknown };
    for (const [index, ref] of chain.entries()) {
      const model = models.getModel(ref.provider, ref.modelId);
      if (!model) throw new Error(`Unknown model ${formatModelRef(ref)}`);
      // Held until the model answers, so a failure before then can go to the next one.
      const held: AssistantMessageEvent[] = [];
      let answering = false;
      for await (const event of models.streamSimple(model, context, rest)) {
        if (!answering && event.type === "start") {
          held.push(event);
          continue;
        }
        if (!answering && event.type === "error" && index < chain.length - 1)
          break;
        if (!answering) {
          answering = true;
          yield* held;
        }
        yield event;
      }
      if (answering) return;
    }
  }

  const stream = ((
    model: Model<string>,
    context: Context,
    options?: SimpleStreamOptions,
  ) =>
    lazyStream(model, async () =>
      routed(context, options),
    )) as Provider["stream"] & Provider["streamSimple"];
  return {
    id: ROUTER.provider,
    name: "Router",
    auth: {
      apiKey: {
        name: "Router",
        resolve: async () => ({ auth: {}, source: "router" }),
      },
    },
    getModels: () => [auto],
    stream,
    streamSimple: stream,
  };
}

/** Register each provider with its credential, and the router over them. */
export async function installModels(
  models: MutableModels,
  credentials: {
    modify(
      id: string,
      update: () => Promise<ApiKeyCredential>,
    ): Promise<unknown>;
  },
  config: ModelConfig,
): Promise<void> {
  for (const { provider, credential } of config.providers) {
    if (credential)
      await credentials.modify(provider.id, async () => credential);
    models.setProvider(provider);
  }
  models.setProvider(routerProvider(models, config));
}
