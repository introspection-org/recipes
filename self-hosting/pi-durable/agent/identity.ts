/**
 * Who a session belongs to. A request carries the user's JWT as a bearer
 * token, from any issuer that publishes a JWKS: Supabase Auth, for one. The
 * first verified request records the user on the session, and a request from
 * anyone else is refused, so a thread or session id alone opens nothing.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";

export interface Principal {
  /** The token's `iss`. */
  issuer: string;
  /** The token's `sub`: the user, in the issuer's namespace. */
  subject: string;
}

export interface IdentityEnv {
  /** The issuer every token must name, e.g. `https://<ref>.supabase.co/auth/v1`. Unset, requests are not authenticated. */
  AUTH_ISSUER?: string;
  /** Where the issuer's keys are. Defaults to `<AUTH_ISSUER>/.well-known/jwks.json`, Supabase's path. */
  AUTH_JWKS_URL?: string;
  /** The audience every token must name. Supabase issues `authenticated`. */
  AUTH_AUDIENCE?: string;
}

/** A request whose bearer token is missing, invalid, or names another user. */
export class Unauthorized extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
  }
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Verify the request's bearer token. Returns undefined when no issuer is
 * configured, which leaves the example open, as it is without this module.
 */
export async function verifyRequest(
  request: Request,
  env: IdentityEnv,
): Promise<Principal | undefined> {
  if (!env.AUTH_ISSUER) return undefined;
  const token = /^Bearer\s+(.+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (!token) throw new Unauthorized(401, "A bearer token is required");
  const jwksUrl =
    env.AUTH_JWKS_URL ??
    `${env.AUTH_ISSUER.replace(/\/$/, "")}/.well-known/jwks.json`;
  let keys = keySets.get(jwksUrl);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(jwksUrl));
    keySets.set(jwksUrl, keys);
  }
  const { payload } = await jwtVerify(token, keys, {
    issuer: env.AUTH_ISSUER,
    audience: env.AUTH_AUDIENCE ?? "authenticated",
  }).catch((error: unknown) => {
    // A token jose refuses is the caller's; anything else, such as an unreachable JWKS, propagates.
    if (
      error instanceof errors.JOSEError &&
      !(error instanceof errors.JWKSTimeout)
    )
      throw new Unauthorized(401, `Invalid token: ${error.code}`);
    throw error;
  });
  if (!payload.sub) throw new Unauthorized(401, "The token names no subject");
  return { issuer: env.AUTH_ISSUER, subject: payload.sub };
}

/** The session's owner. Empty strings until a verified request claims it. */
export const owner = defineDoc<{ issuer: string; subject: string }>({
  kind: "example.owner",
  version: 1,
  scope: "session",
  initial: () => ({ issuer: "", subject: "" }),
  checkpointWhen: () => true,
});

/** Record `principal` as the session's owner, or refuse it when another user owns the session. */
export async function claimSession(
  harness: Harness,
  principal: Principal,
): Promise<void> {
  const mine = await harness.commit(async (tx) => {
    const doc = await tx.doc(owner);
    if (!doc.subject) {
      doc.issuer = principal.issuer;
      doc.subject = principal.subject;
    }
    return doc.issuer === principal.issuer && doc.subject === principal.subject;
  }, BACKGROUND_CONTEXT);
  if (!mine)
    throw new Unauthorized(403, "This session belongs to another user");
}

/** The session's owner, once a verified request has claimed it. */
export async function sessionOwner(
  harness: Harness,
): Promise<Principal | undefined> {
  const { issuer, subject } = await harness.commit(
    async (tx) => ({ ...(await tx.doc(owner)) }),
    BACKGROUND_CONTEXT,
  );
  return subject ? { issuer, subject } : undefined;
}

/** A stable storage name for one user's thread, so two users' thread ids never meet. */
export function threadKey(
  principal: Principal | undefined,
  threadId: string,
): string {
  return principal
    ? `${principal.issuer}|${principal.subject}|${threadId}`
    : threadId;
}

export function unauthorizedResponse(error: Unauthorized): Response {
  return Response.json({ error: error.message }, { status: error.status });
}
