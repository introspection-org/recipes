/**
 * Cloudflare host: one Durable Object per thread, its SQLite as the storage,
 * and an alarm as the wake-up, since an object can be evicted mid-run.
 */
import { DurableObject } from "cloudflare:workers";
import type { Harness, Wake } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { serveAgUi, type AgUiAgent } from "@introspection-ai/recipes/ag-ui";
import { agentOn, openHarness, type AgentEnv } from "../agent/agent";
import {
  claimSession,
  threadKey,
  Unauthorized,
  unauthorizedResponse,
  verifyRequest,
  type IdentityEnv,
  type Principal,
} from "../agent/identity";
import {
  anthropicDirect,
  cloudflareAIGateway,
  type CloudflareGatewayEnv,
} from "../agent/models";
import { chooseModel } from "./model";
import { serveMcp } from "../mcp/server";

interface Env extends AgentEnv, IdentityEnv, CloudflareGatewayEnv {
  /** `1` for the scripted model, for tests and for trying the example with no credential. */
  SCRIPTED_MODEL?: string;
  /** Anthropic directly, ahead of the gateway, for deployments that already set it. */
  ANTHROPIC_API_KEY?: string;
  AGENT_THREAD: DurableObjectNamespace<AgentThread>;
  /** An MCP server elsewhere. Unset, the agent uses the one this Worker serves at `/mcp`. */
  MCP_URL?: string;
}

const RECOVERY_HEARTBEAT_MS = 60_000;

/** The verified user, from the Worker to its object. Only the Worker reaches an object, so the header cannot be forged. */
const PRINCIPAL_HEADER = "x-example-principal";

export class AgentThread extends DurableObject<Env> {
  #agent!: AgUiAgent;
  #harness!: Harness;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      // Armed before anything can throw, so an object whose open fails is started again.
      const fallback = Date.now() + RECOVERY_HEARTBEAT_MS;
      const current = await ctx.storage.getAlarm();
      if (current === null || current > fallback)
        await ctx.storage.setAlarm(fallback);
      this.#harness = await openHarness(
        await openDurableObjectSqliteStorage(ctx.storage),
        env,
        {
          model: chooseModel(
            anthropicDirect(env.ANTHROPIC_API_KEY, env.AGENT_MODEL) ??
              cloudflareAIGateway(env),
            env.SCRIPTED_MODEL,
            "CLOUDFLARE_API_KEY, CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_GATEWAY_ID",
          ),
          // A Worker's own server is reached through its handler, with no trip
          // out to the network and back: the calls are MCP either way.
          mcp: env.MCP_URL
            ? { url: env.MCP_URL }
            : { url: "https://hello.mcp/mcp", fetch: serveMcp },
          // A failed alarm write resets the object; it arms again when it next starts.
          onWake: (wake) =>
            void this.#arm(wake).catch(() => ctx.abort("Alarm write failed")),
        },
      );
      this.#agent = await agentOn(this.#harness, {
        // Work must never start without a wake-up behind it.
        beforeSubmit: () =>
          this.#arm({ ...this.#harness.wake(), active: true }),
      });
      await this.#arm(this.#harness.wake());
      this.#harness.resume();
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const sent = request.headers.get(PRINCIPAL_HEADER);
    if (sent) {
      try {
        await claimSession(this.#harness, JSON.parse(sent) as Principal);
      } catch (error) {
        if (error instanceof Unauthorized) return unauthorizedResponse(error);
        throw error;
      }
    }
    return serveAgUi(this.#agent, request);
  }

  override async alarm(): Promise<void> {
    await this.#arm({ ...this.#harness.wake(), active: true });
    this.#harness.resume();
  }

  /** A heartbeat while work runs, never later than the earliest sleep. */
  async #arm(wake: Wake): Promise<void> {
    const heartbeat = wake.active
      ? Date.now() + RECOVERY_HEARTBEAT_MS
      : undefined;
    const at =
      heartbeat === undefined || wake.at === undefined
        ? (heartbeat ?? wake.at)
        : Math.min(heartbeat, wake.at);
    if (at === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === "/mcp") return serveMcp(request);
    let principal: Principal | undefined;
    try {
      principal = await verifyRequest(request, env);
    } catch (error) {
      if (error instanceof Unauthorized) return unauthorizedResponse(error);
      throw error;
    }
    // The thread picks the object. A body that is not a run still reaches one, which refuses it.
    const body = (await request
      .clone()
      .json()
      .catch(() => null)) as { threadId?: unknown } | null;
    const threadId =
      typeof body?.threadId === "string" && body.threadId
        ? body.threadId
        : "default";
    const forwarded = new Request(request);
    forwarded.headers.delete(PRINCIPAL_HEADER);
    if (principal)
      forwarded.headers.set(PRINCIPAL_HEADER, JSON.stringify(principal));
    return env.AGENT_THREAD.get(
      env.AGENT_THREAD.idFromName(threadKey(principal, threadId)),
    ).fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;
