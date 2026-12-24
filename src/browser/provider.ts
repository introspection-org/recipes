import type { BrowserProviderSession } from "./index.js";

/** Who may run a project's browser in place of the platform. */
export type HostedBrowserProvider = "browserbase" | "kernel";

/**
 * Starts a browser when the agent first needs one, and stops it. What bills by
 * the minute, or holds a person's sign-ins, runs no longer than it is used.
 */
export interface BrowserProvider {
  /** With a browser's id, what tells a viewer which browser to show. */
  readonly name: "introspection" | HostedBrowserProvider;
  /** Named to the agent, in errors. */
  readonly label: string;
  start(options: {
    allowedDomains: readonly string[];
  }): Promise<BrowserProviderSession>;
  stop(id: string): Promise<void>;
  /** Whether a browser that failed a command is over, and its pages with it. */
  ended(id: string): Promise<boolean>;
}
