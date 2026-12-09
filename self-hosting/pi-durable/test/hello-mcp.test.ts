/**
 * A turn's MCP call carries a signed identity for the session's owner, and the
 * hello MCP server verifies it. The server here refuses any call without a
 * valid JWT from the test issuer, so a reply that contains the echo is the
 * proof the signed request reached it and was accepted.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serveAgUi } from "@introspection-ai/recipes/ag-ui";
import { generateKeyPair, jwtVerify, SignJWT } from "jose";
import { agentOn, openHarness } from "../agent/agent";
import { claimSession, Unauthorized, type Principal } from "../agent/identity";
import { scriptedModel } from "../fake/model";
import type { McpBinding } from "../mcp/client";
import { serveMcp } from "../mcp/server";

const ISSUER = "https://issuer.test";
const AUDIENCE = "https://hello.test/mcp";
const { publicKey, privateKey } = await generateKeyPair("ES256");

/** An identity assertion for the owner, as a platform signs one per call: `user_id`, short-lived. */
async function signedFor(owner: Principal | undefined): Promise<string> {
  assert.ok(owner, "the call carried no owner");
  return new SignJWT({ user_id: owner.subject })
    .setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(owner.subject)
    .setIssuedAt()
    .setExpirationTime("60s")
    .sign(privateKey);
}

/** The hello MCP server behind a check of the caller's signed identity; `seen` collects the verified users. */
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
    seen.push(String(verified.payload.user_id));
    return serveMcp(request);
  };
}

async function openAgent(mcp: McpBinding, owner?: Principal) {
  const dir = mkdtempSync(join(tmpdir(), "pi-durable-test-"));
  const harness = await openHarness(
    await openNodeSqliteStorage(join(dir, "thread.sqlite")),
    {},
    { model: scriptedModel(), mcp },
  );
  if (owner) await claimSession(harness, owner);
  return { harness, agent: await agentOn(harness) };
}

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

test("the echo tool's MCP call carries a signed identity the server verifies", async () => {
  const seen: string[] = [];
  const { harness, agent } = await openAgent(
    {
      url: AUDIENCE,
      fetch: guardedServer(seen),
      authorization: signedFor,
    },
    alice,
  );
  const events = await turn(agent, "hello");
  assert.match(events, /Echo: hello/);
  assert.ok(seen.length > 0, "the server verified no request");
  assert.ok(seen.every((user) => user === "alice"));
  await harness.close(BACKGROUND_CONTEXT);
});

test("a call without a signed identity is refused by the server", async () => {
  const seen: string[] = [];
  const { harness, agent } = await openAgent(
    { url: AUDIENCE, fetch: guardedServer(seen) },
    alice,
  );
  const events = await turn(agent, "hello");
  assert.doesNotMatch(events, /Echo: hello/);
  assert.deepEqual(seen, []);
  await harness.close(BACKGROUND_CONTEXT);
});

test("a session refuses a second user, also after it is reopened", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-durable-test-"));
  const file = join(dir, "thread.sqlite");
  for (const round of [1, 2]) {
    const harness = await openHarness(
      await openNodeSqliteStorage(file),
      {},
      {
        model: scriptedModel(),
        mcp: { url: AUDIENCE },
      },
    );
    await claimSession(harness, alice);
    await assert.rejects(
      claimSession(harness, { ...alice, subject: "bob" }),
      (error: unknown) => error instanceof Unauthorized && error.status === 403,
      `round ${round}`,
    );
    await harness.close(BACKGROUND_CONTEXT);
  }
});
