import { egressCredentialLane } from "../egress.js";

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * A project's account with a browser provider, reached through its endpoint:
 * the sandbox's egress attaches the API key, which this process never holds.
 */
export class BrowserAccount {
  constructor(
    private readonly label: string,
    private readonly url: string,
    /** The header the key goes in, which the session locator stands in for. */
    private readonly keyHeader: (locator: string) => Record<string, string>,
    private readonly env: NodeJS.ProcessEnv,
    private readonly fetchImpl: typeof fetch = (...args) =>
      globalThis.fetch(...args),
  ) {}

  /** The answer; undefined for one that `goneOk` lets be missing, or an empty one. */
  async request(
    doing: string,
    method: "GET" | "POST" | "DELETE",
    path: string,
    { body, goneOk = false }: { body?: unknown; goneOk?: boolean } = {},
  ): Promise<unknown> {
    const lane = egressCredentialLane(this.env);
    if (!lane)
      throw new Error(
        `A ${this.label} browser needs the Introspection cloud egress, which attaches the project's API key.`,
      );
    const response = await this.fetchImpl(`${this.url}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        // The env proxy adds the key itself and refuses a request that names one.
        ...(lane.kind === "locator" ? this.keyHeader(lane.locator) : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (goneOk && response.status === 404) return undefined;
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(
        `${this.label} answered ${response.status} when ${doing}: ${detail}`,
      );
    }
    return response.status === 204 ? undefined : response.json();
  }
}
