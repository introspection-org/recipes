import { BrowserAccount } from "./account.js";
import type { BrowserProvider } from "./provider.js";

const SESSIONS_URL = "https://api.browserbase.com/v1/sessions";
const ENDED_STATUSES = ["ERROR", "TIMED_OUT", "COMPLETED"];

export class Browserbase implements BrowserProvider {
  readonly name = "browserbase";
  readonly label = "Browserbase";
  private readonly account: BrowserAccount;

  constructor(env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch) {
    this.account = new BrowserAccount(
      this.label,
      SESSIONS_URL,
      (locator) => ({ "x-bb-api-key": locator }),
      env,
      fetchImpl,
    );
  }

  /**
   * Browserbase reads an entry as the host and its subdomains and holds only
   * top-level navigations to it, so the tool still checks each one.
   */
  async start({ allowedDomains }: { allowedDomains: readonly string[] }) {
    const hosts = [
      ...new Set(allowedDomains.map((entry) => entry.replace(/^\*\./, ""))),
    ];
    const session = (await this.account.request(
      "creating a session",
      "POST",
      "",
      {
        body: {
          browserSettings: hosts.length > 0 ? { allowedDomains: hosts } : {},
        },
      },
    )) as { id?: string; connectUrl?: string };
    if (!session.id || !session.connectUrl)
      throw new Error("Browserbase returned a session without a connect URL.");
    return { id: session.id, endpoint: session.connectUrl };
  }

  async ended(id: string): Promise<boolean> {
    const session = (await this.account.request(
      "reading a session",
      "GET",
      `/${encodeURIComponent(id)}`,
    )) as { status: string };
    return ENDED_STATUSES.includes(session.status);
  }

  /** Ends the session now, so it stops billing, rather than at its timeout. */
  async stop(id: string): Promise<void> {
    await this.account.request(
      "releasing a session",
      "POST",
      `/${encodeURIComponent(id)}`,
      { body: { status: "REQUEST_RELEASE" } },
    );
  }
}
