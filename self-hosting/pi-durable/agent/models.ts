/**
 * The model each host calls, through its platform's own gateway.
 */
import type { ApiKeyCredential } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { vercelAIGatewayProvider } from "@earendil-works/pi-ai/providers/vercel-ai-gateway";

export interface ModelChoice {
  provider: Provider;
  modelId: string;
  /** Unset for a provider that needs none, such as the fake one in ../fake. */
  credential?: ApiKeyCredential;
}

/**
 * Anthropic directly, when `ANTHROPIC_API_KEY` is set. It is how this example
 * chose its model before the gateways, and a session keeps the provider it was
 * created with, so a deployment that set the key keeps it ahead of its gateway.
 */
export function anthropicDirect(
  key: string | undefined,
  modelId: string | undefined,
): ModelChoice | undefined {
  if (!key) return undefined;
  return {
    provider: anthropicProvider(),
    modelId: modelId ?? "claude-sonnet-5-5",
    credential: { type: "api_key", key },
  };
}

/**
 * Vercel AI Gateway, for the Vercel and Node hosts. `key` is an AI Gateway
 * API key or a Vercel OIDC token: the deployment's on Vercel, the one
 * `vercel env pull` writes locally.
 */
export function vercelAIGateway(
  key: string | undefined,
  modelId: string | undefined,
): ModelChoice | undefined {
  if (!key) return undefined;
  return {
    provider: vercelAIGatewayProvider(),
    modelId: modelId ?? "anthropic/claude-sonnet-5.5",
    credential: { type: "api_key", key },
  };
}

export interface CloudflareGatewayEnv {
  CLOUDFLARE_API_KEY?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_GATEWAY_ID?: string;
  AGENT_MODEL?: string;
}

/**
 * Cloudflare AI Gateway, for the Cloudflare host. The account and gateway ids
 * travel on the credential, since a Worker's variables are its `env`, not
 * `process.env`.
 */
export function cloudflareAIGateway(
  env: CloudflareGatewayEnv,
): ModelChoice | undefined {
  if (
    !env.CLOUDFLARE_API_KEY ||
    !env.CLOUDFLARE_ACCOUNT_ID ||
    !env.CLOUDFLARE_GATEWAY_ID
  )
    return undefined;
  return {
    provider: cloudflareAIGatewayProvider(),
    modelId: env.AGENT_MODEL ?? "claude-sonnet-5-5",
    credential: {
      type: "api_key",
      key: env.CLOUDFLARE_API_KEY,
      env: {
        CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
        CLOUDFLARE_GATEWAY_ID: env.CLOUDFLARE_GATEWAY_ID,
      },
    },
  };
}
