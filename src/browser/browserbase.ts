import { egressCredentialLane } from "../egress.js";
import type { BrowserProvider } from "./provider.js";

const SESSIONS_URL = "https://api.browserbase.com/v1/sessions";
const REQUEST_TIMEOUT_MS = 30_000;
const ENDED_STATUSES = ["ERROR", "TIMED_OUT", "COMPLETED"];

/**
 * The project's Browserbase account, reached through its endpoint: the
 * sandbox's egress attaches the API key, which this process never holds.
 */
export class Browserbase implements BrowserProvider {
  readonly name = "browserbase";
  readonly label = "Browserbase";

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly fetchImpl: typeof fetch = (...args) =>
      globalThis.fetch(...args),
  ) {}

  /**
   * Browserbase reads an entry as the host and its subdomains and holds only
   * top-level navigations to it, so the tool still checks each one.
   */
  async start({ allowedDomains }: { allowedDomains: readonly string[] }) {
    const hosts = [
      ...new Set(allowedDomains.map((entry) => entry.replace(/^\*\./, ""))),
    ];
    const session = (await this.request("creating a session", "", {
      browserSettings: hosts.length > 0 ? { allowedDomains: hosts } : {},
    })) as { id?: string; connectUrl?: string };
    if (!session.id || !session.connectUrl)
      throw new Error("Browserbase returned a session without a connect URL.");
    return { id: session.id, endpoint: session.connectUrl };
  }

  async ended(id: string): Promise<boolean> {
    const session = (await this.request(
      "reading a session",
      `/${encodeURIComponent(id)}`,
    )) as { status: string };
    return ENDED_STATUSES.includes(session.status);
  }

  /** Ends the session now, so it stops billing, rather than at its timeout. */
  async stop(id: string): Promise<void> {
    await this.request("releasing a session", `/${encodeURIComponent(id)}`, {
      status: "REQUEST_RELEASE",
    });
  }

  private async request(
    doing: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const lane = egressCredentialLane(this.env);
    if (!lane)
      throw new Error(
        "A Browserbase browser needs the Introspection cloud egress, which attaches the project's API key.",
      );
    const response = await this.fetchImpl(`${SESSIONS_URL}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        // The env proxy adds the key itself and refuses a request that names one.
        ...(lane.kind === "locator" ? { "x-bb-api-key": lane.locator } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(
        `Browserbase answered ${response.status} when ${doing}: ${detail}`,
      );
    }
    return response.json();
  }
}
