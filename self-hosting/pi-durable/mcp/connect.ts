/**
 * MCP credentials from Vercel Connect. The deployment authenticates to Connect
 * with its own Vercel OIDC token, so it holds no MCP credential: Connect keeps
 * each user's grant and answers with a short-lived access token. A session
 * with an owner gets that user's token; one without gets the app's.
 */
import {
  getToken,
  startAuthorization,
  UserAuthorizationRequiredError,
  type ConnectTokenSubject,
} from "@vercel/connect";
import type { Principal } from "../agent/identity";
import { AuthorizationRequired, type McpServer } from "./tools";

export function connectAuthorization(
  connector: string,
): (owner: Principal | undefined) => Promise<string> {
  return async (owner) => {
    const subject: ConnectTokenSubject = owner
      ? { type: "user", id: owner.subject }
      : { type: "app" };
    try {
      return await getToken(connector, { subject });
    } catch (error) {
      if (!(error instanceof UserAuthorizationRequiredError)) throw error;
      // The model gets this as a tool's result and passes the link on to the user.
      const { url } = await startAuthorization(connector, { subject });
      throw new AuthorizationRequired(
        `${owner ? "The user has" : "This app has"} not connected ${connector} yet. Ask them to open ${url}, then try again.`,
        { cause: error },
      );
    }
  };
}

/** The MCP's public hello server, which requires OAuth: what a Connect connector is created for. */
export const PUBLIC_HELLO_MCP =
  "https://example-server.modelcontextprotocol.io/mcp";

export interface ConnectEnv {
  /** The Vercel Connect connector for the hello MCP, as `vercel connect list` names it. */
  HELLO_MCP_CONNECTOR?: string;
  MCP_URL?: string;
}

/**
 * With a connector configured, the agent calls the authenticated public hello
 * server through it; otherwise `fallback`, the host's own unauthenticated one.
 */
export function helloMcp(env: ConnectEnv, fallback: McpServer): McpServer {
  if (!env.HELLO_MCP_CONNECTOR) return fallback;
  return {
    url: env.MCP_URL ?? PUBLIC_HELLO_MCP,
    authorization: connectAuthorization(env.HELLO_MCP_CONNECTOR),
  };
}
