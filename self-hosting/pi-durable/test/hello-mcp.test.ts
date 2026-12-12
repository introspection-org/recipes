/**
 * The agent on the fake model, end to end over AG-UI.
 *
 * A turn's MCP call carries a signed identity for the session's owner, and the
 * hello MCP server verifies it. The server here refuses any request without a
 * valid JWT from the test issuer, so a reply that contains the echo is the
 * proof the signed request reached it and was accepted. The rest covers the
 * model router's fallback, code mode, and several servers.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serveAgUi } from "@introspection-ai/recipes/ag-ui";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { createModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { generateKeyPair, jwtVerify, SignJWT } from "jose";
import { admit, agentOn, openHarness } from "../agent/agent";
import { claimSession, Unauthorized, type Principal } from "../agent/identity";
import {
  cloudflareAIGateway,
  installModels,
  modelConfig,
  ROUTER,
  vercelAIGateway,
} from "../agent/models";
import { hostModels, type ModelEnv } from "../hosts/model";
import { serveMcp } from "../mcp/server";
import {
  AuthorizationRequired,
  McpTools,
  type McpOptions,
  type McpServer,
} from "../mcp/tools";

const ISSUER = "https://issuer.test";
const AUDIENCE = "https://hello.test/mcp";
const { publicKey, privateKey } = await generateKeyPair("ES256");

/**
 * An identity assertion, as a platform signs one per request: `user_id` for
 * the session's owner, short-lived; `app` before there is one, to list tools.
 */
async function signedFor(owner: Principal | undefined): Promise<string> {
  const user = owner?.subject ?? "app";
  return new SignJWT({ user_id: user })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(user)
    .setIssuedAt()
    .setExpirationTime("60s")
    .sign(privateKey);
}

/** The hello MCP server behind a check of the caller's signed identity; `seen` collects `method user` per request. */
function guardedServer(seen: string[]) {
  return async (request: Request): Promise<Response> => {
    const token = /^Bearer (.+)$/.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (!token) return new Response("missing bearer token", { status: 401 });
    const verified = await jwtVerify(token, publicKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
    }).catch(() => undefined);
    if (!verified) return new Response("invalid token", { status: 401 });
    const { method } = (await request.clone().json()) as { method?: string };
    seen.push(`${method} ${String(verified.payload.user_id)}`);
    return serveMcp(request);
  };
}

const scripted: ModelEnv = { AGENT_MODEL: "fake/scripted" };

async function openAgent(
  mcp: McpOptions,
  options: { owner?: Principal; models?: ModelEnv } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pi-durable-test-"));
  const harness = await openHarness(
    await openNodeSqliteStorage(join(dir, "thread.sqlite")),
    { models: hostModels([], options.models ?? scripted, "a model"), mcp },
  );
  await admit(harness, options.owner);
  return { harness, agent: await agentOn(harness) };
}

const hello: McpServer = { url: "https://hello.test/mcp", fetch: serveMcp };

/** The assistant's text in an AG-UI event stream, joined from its deltas. */
const textIn = (events: string) =>
  events
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map(
      (line) => JSON.parse(line.slice(6)) as { type: string; delta?: string },
    )
    .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
    .map((event) => event.delta)
    .join("");

/** Run one turn over AG-UI and return the whole event stream as text. */
async function turn(
  agent: Awaited<ReturnType<typeof agentOn>>,
  text: string,
): Promise<string> {
  const response = await serveAgUi(
    agent,
    new Request("http://host.test/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        threadId: "thread-1",
        runId: `run-${Date.now()}`,
        messages: [{ id: `user-${Date.now()}`, role: "user", content: text }],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      }),
    }),
  );
  assert.equal(response.status, 200);
  return response.text();
}

const alice = { issuer: "https://auth.test", subject: "alice" };

test("an MCP call carries a signed identity for the session's owner", async () => {
  const seen: string[] = [];
  const { harness, agent } = await openAgent(
    {
      servers: {
        hello: {
          url: AUDIENCE,
          fetch: guardedServer(seen),
          authorization: signedFor,
        },
      },
    },
    { owner: alice },
  );
  const events = await turn(agent, "hello");
  assert.match(events, /mcp__hello__echo/);
  assert.match(events, /Echo: hello/);
  const calls = seen.filter((entry) => entry.startsWith("tools/call "));
  assert.ok(calls.length > 0, "the server verified no call");
  assert.deepEqual(new Set(calls), new Set(["tools/call alice"]));
  await harness.close(BACKGROUND_CONTEXT);
});

test("a server that requires a signed identity refuses an agent without one", async () => {
  const seen: string[] = [];
  await assert.rejects(
    openAgent(
      { servers: { hello: { url: AUDIENCE, fetch: guardedServer(seen) } } },
      { owner: alice },
    ),
  );
  assert.deepEqual(seen, []);
});

test("a connector only users have granted lists its tools for the session's owner", async () => {
  const seen: string[] = [];
  const { harness, agent } = await openAgent(
    {
      servers: {
        hello: {
          url: AUDIENCE,
          fetch: guardedServer(seen),
          authorization: async (owner) => {
            if (!owner)
              throw new AuthorizationRequired(
                "This app has not connected hello yet.",
              );
            return signedFor(owner);
          },
        },
      },
    },
    { owner: alice },
  );
  const events = await turn(agent, "hello");
  assert.match(events, /Echo: hello/);
  assert.ok(
    seen.includes("tools/list alice"),
    "tools were not listed for alice",
  );
  assert.ok(
    !seen.some((entry) => entry.endsWith(" app")),
    "a request went as the app",
  );
  await harness.close(BACKGROUND_CONTEXT);
});

test("a user who has not connected a server gets the link from the agent", async () => {
  const { harness, agent } = await openAgent(
    {
      servers: {
        hello: {
          url: AUDIENCE,
          authorization: async () => {
            throw new AuthorizationRequired(
              "The user has not connected hello yet. Ask them to open https://connect.test/hello, then try again.",
            );
          },
        },
      },
    },
    { owner: alice },
  );
  const events = await turn(agent, "hello");
  assert.match(events, /"toolCallName":"mcp__hello__connect"/);
  assert.match(textIn(events), /https:\/\/connect\.test\/hello/);
  await harness.close(BACKGROUND_CONTEXT);
});

test("the router answers with the fallback when the primary fails", async () => {
  const { harness, agent } = await openAgent(
    { servers: { hello } },
    {
      models: {
        AGENT_MODEL: "fake/failing",
        AGENT_FALLBACK_MODEL: "fake/scripted",
      },
    },
  );
  const events = await turn(agent, "what is 6 * 7");
  assert.match(textIn(events), /The answer is 42/);
  assert.doesNotMatch(events, /fails every request/);
  await harness.close(BACKGROUND_CONTEXT);
});

test("without a fallback, a failing primary's error reaches the client", async () => {
  const { harness, agent } = await openAgent(
    { servers: { hello } },
    { models: { AGENT_MODEL: "fake/failing" } },
  );
  const events = await turn(agent, "what is 6 * 7");
  assert.doesNotMatch(textIn(events), /The answer is/);
  assert.match(events, /RUN_ERROR/);
  await harness.close(BACKGROUND_CONTEXT);
});

test("the router calls each model with its own provider's credential", async () => {
  const faux = fauxProvider({ provider: "keyed", models: [{ id: "model" }] });
  faux.setResponses([fauxAssistantMessage("hi")]);
  const keys: (string | undefined)[] = [];
  // Anthropic's auth reads the stored key, as every real provider's does; the faux one's reads none.
  const keyed: Provider = {
    ...faux.provider,
    auth: anthropicProvider().auth,
    streamSimple: (model, context, options) => {
      keys.push(options?.apiKey);
      return faux.provider.streamSimple(model, context, options);
    },
  };
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  await installModels(models, credentials, {
    providers: [
      { provider: keyed, credential: { type: "api_key", key: "secret" } },
    ],
    primary: { provider: "keyed", modelId: "model" },
  });
  const router = models.getModel(ROUTER.provider, ROUTER.modelId);
  assert.ok(router);
  const reply = await models.completeSimple(router, {
    messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
  });
  assert.equal(reply.stopReason, "stop");
  assert.deepEqual(keys, ["secret"]);
});

/** A faux provider that records the tools each request offers, then answers with `steps`. */
function recording(
  steps: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
) {
  const faux = fauxProvider({ provider: "legacy", models: [{ id: "model" }] });
  const offered: string[][] = [];
  faux.setResponses(
    steps.map((step) =>
      typeof step === "function"
        ? step
        : (conversation) => {
            offered.push(
              getCurrentTools(conversation.messages).map((tool) => tool.name),
            );
            return step;
          },
    ),
  );
  const models = {
    providers: [{ provider: faux.provider }],
    primary: { provider: "legacy", modelId: "model" },
  };
  return { models, offered };
}

test("a session from before the MCP servers were listed can still call echo", async () => {
  const { models, offered } = recording([
    fauxAssistantMessage(fauxToolCall("echo", { message: "hi" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("done"),
  ]);
  const file = join(
    mkdtempSync(join(tmpdir(), "pi-durable-test-")),
    "thread.sqlite",
  );
  // The session as the example created it then: its model recorded, and no tool choices.
  const before = await Harness.open(
    await openNodeSqliteStorage(file),
    {
      models: createModels({ credentials: new InMemoryCredentialStore() }),
      registry: createRegistry(),
    },
    BACKGROUND_CONTEXT,
  );
  await before.root(BACKGROUND_CONTEXT, { agent: { model: models.primary } });
  await before.close(BACKGROUND_CONTEXT);
  const harness = await openHarness(await openNodeSqliteStorage(file), {
    models,
    mcp: { servers: { hello } },
  });
  await admit(harness, undefined);
  const events = await turn(await agentOn(harness), "hello");
  assert.ok(offered[0]?.includes("echo"), "the session lost echo");
  assert.match(events, /"toolCallName":"echo"/);
  assert.match(events, /Echo: hi/);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a new session is not offered the original echo", async () => {
  const { models, offered } = recording([fauxAssistantMessage("hi")]);
  const dir = mkdtempSync(join(tmpdir(), "pi-durable-test-"));
  const harness = await openHarness(
    await openNodeSqliteStorage(join(dir, "thread.sqlite")),
    { models, mcp: { servers: { hello } } },
  );
  await turn(await agentOn(harness), "hello");
  assert.ok(offered[0]?.includes("mcp__hello__echo"));
  assert.ok(!offered[0]?.includes("echo"), "a new session was offered echo");
  await harness.close(BACKGROUND_CONTEXT);
});

test("in code mode the model calls MCP tools from a script", async () => {
  const { harness, agent } = await openAgent({
    servers: { hello },
    mode: "codemode",
    sandbox: new CodemodeSandbox(),
  });
  const events = await turn(agent, "hello");
  assert.match(events, /"toolCallName":"codemode"/);
  assert.doesNotMatch(events, /"toolCallName":"mcp__hello__echo"/);
  assert.match(events, /Echo: hello/);
  await harness.close(BACKGROUND_CONTEXT);
});

test("each MCP server's tools are listed under its own name", async () => {
  const registry = createRegistry();
  await new McpTools(
    {
      servers: {
        hello,
        docs: { url: "https://docs.test/mcp", fetch: serveMcp },
      },
    },
    registry,
  ).list(undefined);
  const names = registry
    .snapshot()
    .tools()
    .filter(({ tool }) => tool.name !== "echo")
    .map(({ tool }) => tool.name);
  assert.deepEqual(names.sort(), [
    "mcp__docs__echo",
    "mcp__docs__get_greeting",
    "mcp__hello__echo",
    "mcp__hello__get_greeting",
  ]);
});

test("a session refuses a second user, also after it is reopened", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-durable-test-"));
  const file = join(dir, "thread.sqlite");
  for (const round of [1, 2]) {
    const harness = await openHarness(await openNodeSqliteStorage(file), {
      models: hostModels([], scripted, "a model"),
      mcp: { servers: {} },
    });
    await claimSession(harness, alice);
    await assert.rejects(
      claimSession(harness, { ...alice, subject: "bob" }),
      (error: unknown) => error instanceof Unauthorized && error.status === 403,
      `round ${round}`,
    );
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("each gateway defaults to cheap models, and a model you name gets no fallback you did not", () => {
  const gateway = vercelAIGateway("key");
  const defaults = modelConfig(gateway, {}, "a key");
  assert.deepEqual(defaults.primary, {
    provider: "vercel-ai-gateway",
    modelId: "nvidia/nemotron-3.5-lightning-free",
  });
  assert.deepEqual(defaults.fallback, {
    provider: "vercel-ai-gateway",
    modelId: "recursive/flint-v1.1",
  });
  const named = modelConfig(
    gateway,
    { AGENT_MODEL: "vercel-ai-gateway/anthropic/claude-sonnet-5.5" },
    "a key",
  );
  assert.equal(named.fallback, undefined);
  const cloudflare = modelConfig(
    cloudflareAIGateway({
      CLOUDFLARE_API_KEY: "key",
      CLOUDFLARE_ACCOUNT_ID: "account",
    }),
    {},
    "a key",
  );
  assert.deepEqual(
    [cloudflare.primary.modelId, cloudflare.fallback?.modelId],
    ["gpt-5.4-nano", "claude-haiku-5-5"],
  );
  assert.equal(
    cloudflareAIGateway({
      CLOUDFLARE_API_KEY: "key",
      CLOUDFLARE_ACCOUNT_ID: "a",
    })[0]?.credential?.env?.CLOUDFLARE_GATEWAY_ID,
    "default",
  );
});
