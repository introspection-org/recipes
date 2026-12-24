import type { BrowserProvider } from "./provider.js";

const REQUEST_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 120_000;
const START_POLL_MS = 1_000;
const ENDED_STATUSES = ["completed", "failed", "cancelled", "cancelling"];

interface BrowserTask {
  id: string;
  status: string;
  metadata?: { error?: unknown } | null;
}

/**
 * The agent's browser as a task of its own on the platform, which runs our
 * Chromium or opens the project's Browserbase. The agent sends it commands and
 * never gets the browser itself, whose sign-ins it could then read.
 */
export class IntrospectionBrowser implements BrowserProvider {
  readonly name = "introspection";
  readonly label = "Introspection";
  private readonly serviceUrl: string;

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly fetchImpl: typeof fetch = (...args) =>
      globalThis.fetch(...args),
    private readonly wait: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    const url = env.INTROSPECTION_TASK_BROWSER_SERVICE_URL?.trim();
    if (!url)
      throw new Error("INTROSPECTION_TASK_BROWSER_SERVICE_URL is not set");
    this.serviceUrl = url;
  }

  /** The platform holds the browser to the allowed sites, from the Recipe it runs. */
  async start() {
    const { task } = await this.request<{ task: BrowserTask }>("", {
      kind: "browser",
    });
    const token = this.env.INTROSPECTION_TOKEN?.trim();
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const deadline = Date.now() + START_TIMEOUT_MS;
    try {
      while (!(await this.answers(headers))) {
        const { status, metadata } = await this.read(task.id);
        if (ENDED_STATUSES.includes(status))
          throw new Error(
            typeof metadata?.error === "string"
              ? `The browser did not start: ${metadata.error}`
              : "The browser did not start.",
          );
        if (Date.now() > deadline)
          throw new Error(
            "The browser is taking too long to start; try again.",
          );
        await this.wait(START_POLL_MS);
      }
    } catch (err) {
      await this.stop(task.id).catch(() => undefined);
      throw err;
    }
    return {
      id: task.id,
      endpoint: this.serviceUrl,
      commandsOnly: true,
      ...(headers ? { headers } : {}),
    };
  }

  async stop(id: string): Promise<void> {
    await this.request(`/${encodeURIComponent(id)}/archive`, {});
  }

  async ended(id: string): Promise<boolean> {
    return ENDED_STATUSES.includes((await this.read(id)).status);
  }

  private read(id: string): Promise<BrowserTask> {
    return this.request<BrowserTask>(`/${encodeURIComponent(id)}`);
  }

  /** Until the browser is up nothing answers for it, or the egress says there is none. */
  private async answers(
    headers: Record<string, string> | undefined,
  ): Promise<boolean> {
    try {
      const response = await this.fetchImpl(this.serviceUrl, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ command: "tabs", args: {} }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const base = this.env.INTROSPECTION_BASE_API_URL?.trim();
    const token = this.env.INTROSPECTION_TOKEN?.trim();
    if (!base || !token)
      throw new Error(
        "A browser can only be started from an Introspection task.",
      );
    const response = await this.fetchImpl(
      `${base.replace(/\/+$/, "")}/v1/tasks${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`Introspection answered ${response.status}: ${detail}`);
    }
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
}
