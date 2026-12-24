import type { BrowserProviderSession } from "./index.js";

/** Ours, or one the project bound in its place. */
export type BrowserProviderName = "introspection" | "browserbase" | "kernel";

/**
 * Starts a browser when the agent first needs one, and stops it. What bills by
 * the minute, or holds a person's sign-ins, runs no longer than it is used.
 */
export interface BrowserProvider {
  /** With a browser's id, what tells a viewer which browser to show. */
  readonly name: BrowserProviderName;
  /** Named to the agent, in errors. */
  readonly label: string;
  /** `signal` gives up on a browser still starting, and stops it. */
  start(options: {
    allowedDomains: readonly string[];
    signal?: AbortSignal;
  }): Promise<BrowserProviderSession>;
  stop(id: string): Promise<void>;
  /** Whether a browser that failed a command is over, and its pages with it. */
  ended(id: string): Promise<boolean>;
}
