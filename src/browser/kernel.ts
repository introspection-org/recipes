import { BrowserAccount } from "./account.js";
import type { BrowserProvider } from "./provider.js";

const BROWSERS_URL = "https://api.onkernel.com/browsers";
/** Counted while nobody is connected, so it is what a lost agent leaves running. */
const IDLE_TIMEOUT_SECONDS = 60;
const STOP_ATTEMPTS = 4;

export class Kernel implements BrowserProvider {
  readonly name = "kernel";
  readonly label = "Kernel";
  private readonly account: BrowserAccount;

  constructor(
    env: NodeJS.ProcessEnv,
    fetchImpl?: typeof fetch,
    private readonly retryMs = 1000,
  ) {
    this.account = new BrowserAccount(
      this.label,
      BROWSERS_URL,
      (locator) => ({ authorization: `Bearer ${locator}` }),
      env,
      fetchImpl,
    );
  }

  /** Kernel holds all of the browser's traffic to these, not only its navigations. */
  async start({ allowedDomains }: { allowedDomains: readonly string[] }) {
    // Its `*.example.com` leaves out example.com itself.
    const hosts = [
      ...new Set(
        allowedDomains.flatMap((entry) => [entry, entry.replace(/^\*\./, "")]),
      ),
    ];
    const browser = (await this.account.request(
      "creating a browser",
      "POST",
      "",
      {
        body: {
          headless: false,
          timeout_seconds: IDLE_TIMEOUT_SECONDS,
          viewport: { width: 1280, height: 800 },
          ...(hosts.length > 0 ? { network: { allowed_hosts: hosts } } : {}),
        },
      },
    )) as { session_id?: string; cdp_ws_url?: string };
    if (!browser.session_id || !browser.cdp_ws_url)
      throw new Error("Kernel returned a browser without a connect URL.");
    return { id: browser.session_id, endpoint: browser.cdp_ws_url };
  }

  async ended(id: string): Promise<boolean> {
    const browser = await this.account.request(
      "reading a browser",
      "GET",
      `/${encodeURIComponent(id)}`,
      { goneOk: true },
    );
    return browser === undefined;
  }

  /** A delete can be accepted and leave the browser running, so each is checked. */
  async stop(id: string): Promise<void> {
    for (let attempt = 0; attempt < STOP_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryMs));
      await this.account.request(
        "deleting a browser",
        "DELETE",
        `/${encodeURIComponent(id)}`,
        { goneOk: true },
      );
      if (await this.ended(id)) return;
    }
    throw new Error("Kernel did not end the browser.");
  }
}
