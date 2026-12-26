import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  BROWSER_COMMANDS,
  createBrowserExtension,
  hostAllowed,
  intersectDomains,
  registerBrowserTool,
  resolveBrowserConfig,
  type BrowserAgentModule,
  type BrowserSessionEvent,
} from "../src/browser/index.js";
import {
  assertBrowserDecision,
  decisionModels,
  offersBrowserRun,
  resolveDecisionModels,
  type DecisionRegistry,
} from "../src/browser/decision.js";
import { IntrospectionBrowser } from "../src/browser/introspection.js";
import { loadRecipeBrowser } from "../src/browser/module.js";
import { Kernel } from "../src/browser/kernel.js";
import { browserRecordingsDir } from "../src/browser/recording.js";
import { loadRecipeConnectors } from "../src/connector-tools.js";
import {
  readPiPackageManifest,
  validatePiPackageManifest,
} from "../src/recipe/package.js";
import type { Exchange } from "./helpers/browser-task-recording.js";
import { createMockExtensionAPI } from "./helpers/mock-extension.js";

const ENV = {
  INTROSPECTION_TASK_BROWSER_CDP_URL: "http://127.0.0.1:9222",
  INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS: "app.example.com, *.shop.test",
};

type DriverOptions = ConstructorParameters<
  BrowserAgentModule["DecisionDriver"]
>[0];

const JEV = { model: "typesafe/jev-latest" };

/** Pi's registry with these decision models; `keyed` providers have a credential. */
function registry(
  keyed: string[] = ["typesafe"],
  classify: DecisionRegistry["classify"] = async (model) => ({
    api: model.api,
    provider: model.provider,
    model: model.id,
    answers: {},
    stopReason: "stop",
    timestamp: 0,
  }),
) {
  const models = [
    ["typesafe", "jev-latest", "typesafe-system-one"],
    ["openrouter", "typesafe/jev-1.14", "typesafe-system-one"],
    ["openai", "gpt-6-luna", "openai-decisions"],
  ].map(([provider, id, api]) => ({
    type: "classifier",
    provider,
    id,
    api,
    baseUrl: `https://${provider}.test/v1`,
  }));
  const of = (provider?: string) =>
    models.filter((model) => model.provider === provider);
  return {
    getModelsOfType: (_type: string, provider?: string) => of(provider),
    getAvailableOfType: async (_type: string, provider?: string) =>
      of(provider).filter((model) => keyed.includes(model.provider!)),
    classify,
  } as unknown as DecisionRegistry;
}

/**
 * Stands in for the runtime-supplied `@introspection-sdk/browser-agent`, whose
 * own suite drives real Chromium. This records what the tool asks of it.
 */
function agentModule(
  open: Array<{ tab_id: string; url: string }> = [
    { tab_id: "tab_1", url: "about:blank" },
  ],
) {
  const calls: Record<string, unknown>[] = [];
  const connects: Array<{ endpoint: string; options: unknown }> = [];
  const drivers: DriverOptions[] = [];
  const listeners: Array<(event: BrowserSessionEvent) => void> = [];
  // The first is the active one.
  const tabs = new Map(open.map((tab) => [tab.tab_id, tab.url]));
  const emit = (event: BrowserSessionEvent) => {
    if ("url" in event && event.tab_id && event.url)
      tabs.set(event.tab_id, event.url);
    for (const listener of listeners) listener(event);
  };
  let toolOptions:
    Parameters<BrowserAgentModule["createBrowserTool"]>[0] | undefined;
  const module: BrowserAgentModule = {
    BrowserSession: {
      async connect(endpoint, options) {
        connects.push({ endpoint, options });
        return {
          onEvent(listener) {
            listeners.push(listener);
            return () => undefined;
          },
          tabList: async () =>
            [...tabs].map(([tab_id, url], i) => ({
              tab_id,
              url,
              active: i === 0,
            })),
        };
      },
    },
    createBrowserTool(options) {
      toolOptions = options;
      return {
        commands: options.commands ?? [],
        async call(input) {
          calls.push(input);
          if (input.command === "navigate") {
            await options.validateTarget?.(input.url as string);
            const { pathname } = new URL(input.url as string);
            emit({
              type: "page.navigated",
              tab_id: (input.tab_id as string | undefined) ?? "tab_1",
              url:
                pathname === "/redirect-out"
                  ? "https://other.test/redirected"
                  : (input.url as string),
            });
          }
          // A link, form or redirect: the page leaves without navigate.
          if (input.element === "el_link_out")
            emit({
              type: "page.navigated",
              tab_id: "tab_1",
              url: "https://other.test/landing",
            });
          if (input.command === "screenshot")
            return {
              mime_type: "image/jpeg",
              data: "AAAA",
              width: 800,
              height: 600,
            };
          if (input.command === "observe")
            return {
              url: "https://app.example.com",
              elements: [],
              screenshot: "BBBB",
            };
          if (input.command === "run")
            return { status: "done", drivers: options.drivers?.(input) };
          return { ok: true, echo: input };
        },
      };
    },
    DecisionDriver: class {
      constructor(opts: DriverOptions) {
        drivers.push(opts);
      }
    } as unknown as BrowserAgentModule["DecisionDriver"],
  };
  return {
    module,
    calls,
    connects,
    drivers,
    emit,
    toolOptions: () => toolOptions,
  };
}

const tool = (pi: ReturnType<typeof createMockExtensionAPI>) =>
  pi.tools.get("browser")!;
const exec = (
  pi: ReturnType<typeof createMockExtensionAPI>,
  input: Record<string, unknown>,
  modelRegistry = registry(),
  signal?: AbortSignal,
) =>
  tool(pi).execute(
    "call-1",
    input as never,
    signal as never,
    undefined as never,
    { modelRegistry } as never,
  );

describe("browser recording", () => {
  const chunk = {
    seq: 0,
    started_at: 1,
    ended_at: 2,
    events: 3,
    data: new Uint8Array([1]),
  };

  function recorder(env: NodeJS.ProcessEnv, record?: () => never) {
    const agent = agentModule();
    const dir = join(mkdtempSync(join(tmpdir(), "recordings-")), "recordings");
    const asked: Array<Record<string, unknown>> = [];
    const connect = agent.module.BrowserSession.connect;
    agent.module.BrowserSession.connect = async (...args) => ({
      ...(await connect(...args)),
      async record(options) {
        record?.();
        asked.push(options as never);
        return {
          flush: () => options.onChunk(chunk),
          // The last chunk is handed over by stop.
          stop: () => options.onChunk({ ...chunk, seq: 1 }),
        };
      },
    });
    const hooks = new Map<string, () => Promise<void>>();
    const pi = createMockExtensionAPI();
    registerBrowserTool(
      Object.assign(pi, {
        on: (event: string, hook: () => Promise<void>) =>
          void hooks.set(event, hook),
      }) as never,
      {
        env,
        loadAgent: async () => agent.module,
        recording: { dir, maskText: true },
        fetch: async () =>
          Response.json({
            id: "bb_1",
            connectUrl: "wss://x",
            status: "RUNNING",
          }),
      },
    );
    const files = () =>
      existsSync(dir)
        ? (readdirSync(dir, { recursive: true }) as string[]).sort()
        : [];
    return { pi, dir, files, asked, hooks };
  }

  it("writes a file when the agent settles and at shutdown, under the id its results carry", async () => {
    const { pi, dir, files, asked, hooks } = recorder(ENV);
    const result = await exec(pi, { command: "observe" });
    const { browser_session: id } = result.details as Record<string, string>;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(result.content)).not.toContain(id);
    expect(asked[0]).toMatchObject({ maskText: true });
    expect(files()).toEqual([]);
    await hooks.get("agent_settled")!();
    expect(files()).toEqual([
      id,
      `${id}/.gitignore`,
      `${id}/000000-1-2.jsonl.gz`,
    ]);
    await hooks.get("session_shutdown")!();
    expect(files()).toContain(`${id}/000001-1-2.jsonl.gz`);
    expect(readFileSync(join(dir, id!, "000000-1-2.jsonl.gz"))).toEqual(
      Buffer.from(chunk.data),
    );
    expect(readFileSync(join(dir, id!, ".gitignore"), "utf8")).toBe("*\n");
  });

  it("leaves a .gitignore that was already there alone", async () => {
    const { pi, dir, hooks } = recorder(ENV);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "mine\n");
    await exec(pi, { command: "observe" });
    await hooks.get("session_shutdown")!();
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("mine\n");
  });

  it("disconnects at shutdown, after the last chunk, so the process can exit", async () => {
    const agent = agentModule();
    const order: string[] = [];
    const connect = agent.module.BrowserSession.connect;
    agent.module.BrowserSession.connect = async (...args) => ({
      ...(await connect(...args)),
      record: async () => ({
        flush: async () => undefined,
        stop: async () => void order.push("stop"),
      }),
      close: () => void order.push("close"),
    });
    const hooks = new Map<string, () => Promise<void>>();
    const pi = Object.assign(createMockExtensionAPI(), {
      on: (event: string, hook: () => Promise<void>) =>
        void hooks.set(event, hook),
    });
    registerBrowserTool(pi as never, {
      env: ENV,
      loadAgent: async () => agent.module,
      recording: { dir: "/unused" },
    });
    await exec(pi, { command: "observe" });
    await hooks.get("session_shutdown")!();
    expect(order).toEqual(["stop", "close"]);
  });

  it("does not fail the browser when recording cannot start", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { pi, files, hooks } = recorder(ENV, () => {
      throw new Error("no rrweb");
    });
    const result = await exec(pi, { command: "observe" });
    expect(result.details).not.toHaveProperty("browser_session");
    await hooks.get("agent_settled")!();
    expect(files()).toEqual([]);
    expect(warn).toHaveBeenCalledWith("[browser] recording: no rrweb");
    warn.mockRestore();
  });

  it("never records a hosted browser", async () => {
    const { pi, files, asked, hooks } = recorder({
      INTROSPECTION_TASK_BROWSER_PROVIDER: "browserbase",
      INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS: "app.example.com",
      INTROSPECTION_EGRESS_PROXY_NATIVE: "1",
      INTROSPECTION_TOKEN: "locator-1",
    });
    const result = await exec(pi, { command: "observe" });
    expect(result.details).not.toHaveProperty("browser_session");
    await hooks.get("agent_settled")!();
    expect([asked, files()]).toEqual([[], []]);
  });
});

describe("resolveBrowserConfig", () => {
  it("reads the INTROSPECTION_TASK_BROWSER_* contract", () => {
    expect(resolveBrowserConfig({})).toBeNull();
    expect(
      resolveBrowserConfig({ INTROSPECTION_TASK_BROWSER_CDP_URL: "  " }),
    ).toBeNull();
    expect(
      resolveBrowserConfig({
        ...ENV,
      }),
    ).toEqual({
      cdpUrl: "http://127.0.0.1:9222",
      allowedDomains: ["app.example.com", "*.shop.test"],
    });
  });

  it("matches hosts and wildcards", () => {
    expect(hostAllowed("https://x.test", [])).toBe(true);
    expect(hostAllowed("https://eu.shop.test/a", ["*.shop.test"])).toBe(true);
    expect(hostAllowed("https://evilshop.test/", ["*.shop.test"])).toBe(false);
    expect(hostAllowed("nope", ["a.test"])).toBe(false);
  });

  it("does not admit the apex through a wildcard", () => {
    expect(hostAllowed("https://shop.test/", ["*.shop.test"])).toBe(false);
    expect(hostAllowed("https://shop.test./", ["*.shop.test"])).toBe(false);
    expect(
      hostAllowed("https://shop.test/", ["*.shop.test", "shop.test"]),
    ).toBe(true);
  });

  it("matches entries case- and whitespace-insensitively", () => {
    expect(hostAllowed("https://APP.example.com/", [" App.Example.COM "])).toBe(
      true,
    );
    expect(hostAllowed("https://eu.shop.test./", ["*.SHOP.test."])).toBe(true);
  });
});

describe("browser tool", () => {
  it("registers one tool whose schema covers the allowed commands only", () => {
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, { env: ENV, commands: ["observe", "act"] });
    const params = tool(pi).parameters as {
      anyOf: Array<{ properties: { command: { const: string } } }>;
    };
    expect(params.anyOf.map((v) => v.properties.command.const)).toEqual([
      "observe",
      "act",
    ]);
    expect(tool(pi).description).toContain("untrusted data");
  });

  it("offers run only to an agent with a decision model", () => {
    const without = createMockExtensionAPI();
    registerBrowserTool(without, { env: ENV });
    const commands = (p: typeof without) =>
      (
        tool(p).parameters as {
          anyOf: Array<{ properties: { command: { const: string } } }>;
        }
      ).anyOf.map((v) => v.properties.command.const);
    expect(commands(without)).not.toContain("run");
    expect(() =>
      registerBrowserTool(createMockExtensionAPI(), {
        env: ENV,
        commands: ["run"],
      }),
    ).toThrow(/set the agent's ai\.decision/);

    const withJev = createMockExtensionAPI();
    registerBrowserTool(withJev, { env: ENV, decision: JEV });
    expect(commands(withJev)).toEqual([...BROWSER_COMMANDS]);

    // One allowlist serves agents with a decision model and without.
    const shared = createMockExtensionAPI();
    registerBrowserTool(shared, { env: ENV, commands: ["observe", "run"] });
    expect(commands(shared)).toEqual(["observe"]);
  });

  it("rejects unknown commands and registers nothing for an empty allowlist", () => {
    expect(() =>
      registerBrowserTool(createMockExtensionAPI(), {
        env: ENV,
        commands: ["teleport"],
      }),
    ).toThrow(/Unknown browser command/);
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, { env: ENV, commands: [] });
    expect(pi.tools.has("browser")).toBe(false);
  });

  it("connects lazily, once, and dispatches every call through the agent package", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, { env: ENV, loadAgent: async () => agent.module });
    expect(agent.connects).toHaveLength(0);

    const acted = (await exec(pi, {
      command: "act",
      element: "el_a_1",
      action: "click",
    })) as {
      details: { ok: boolean };
    };
    expect(acted.details.ok).toBe(true);
    await exec(pi, { command: "tabs" });
    expect(agent.connects).toEqual([
      {
        endpoint: "http://127.0.0.1:9222",
        options: { allowedDomains: ["app.example.com", "*.shop.test"] },
      },
    ]);
    await exec(pi, { command: "press", keys: ["ArrowLeft", "Space"] });
    await exec(pi, { command: "act", action: "click", x: 10, y: 20 });
    expect(agent.calls.map((c) => c.command)).toEqual([
      "act",
      "tabs",
      "press",
      "act",
    ]);
  });

  it("returns screenshots as image content", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, { env: ENV, loadAgent: async () => agent.module });
    const shot = (await exec(pi, { command: "screenshot" })) as {
      content: Array<{ type: string; data?: string }>;
    };
    expect(shot.content).toEqual([
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
      { type: "text", text: "800x600 pixels" },
    ]);
    const observed = (await exec(pi, { command: "observe" })) as {
      content: Array<{ type: string }>;
      details: object;
    };
    expect(observed.content.map((c) => c.type)).toEqual(["image", "text"]);
    expect(observed.details).not.toHaveProperty("screenshot");
  });

  it("validates arguments against the command schema", async () => {
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      loadAgent: async () => agentModule().module,
    });
    await expect(
      exec(pi, { command: "act", element: "el_a_1" }),
    ).rejects.toThrow(/follow the command schema/);
    await expect(exec(pi, { command: "observe", bogus: 1 })).rejects.toThrow(
      /follow the command schema/,
    );
    await expect(exec(pi, { command: "press", keys: [] })).rejects.toThrow(
      /follow the command schema/,
    );
  });

  it("requires act to name an element, or both x and y to click", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, { env: ENV, loadAgent: async () => agent.module });
    for (const input of [
      { command: "act", action: "click" },
      { command: "act", action: "click", x: 10 },
      { command: "act", action: "click", y: 20 },
      { command: "act", action: "type", text: "hi", x: 10, y: 20 },
      { command: "act", action: "click", element: "el_a_1", x: 10, y: 20 },
    ]) {
      await expect(exec(pi, input), JSON.stringify(input)).rejects.toThrow(
        /follow the command schema/,
      );
    }
    expect(agent.calls).toEqual([]);
    await exec(pi, { command: "act", action: "click", x: 10, y: 20 });
    await exec(pi, { command: "act", action: "type", element: "el_a_1" });
    expect(agent.calls).toHaveLength(2);
    const act = (
      tool(pi).parameters as {
        anyOf: Array<{
          properties: { command: { const: string } };
          anyOf?: unknown;
        }>;
      }
    ).anyOf.find((variant) => variant.properties.command.const === "act");
    expect(act?.anyOf).toBeDefined();
  });

  it("never navigates to the apex a Recipe's wildcard leaves out", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: {
        ...ENV,
        INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS: "shop.test,*.shop.test",
      },
      allowedDomains: ["*.SHOP.test"],
      loadAgent: async () => agent.module,
    });
    await exec(pi, { command: "navigate", url: "https://eu.shop.test/" });
    await expect(
      exec(pi, { command: "navigate", url: "https://shop.test/" }),
    ).rejects.toThrow(/outside this Recipe's allowed domains/);
  });

  it("applies the Recipe's allowed domains on navigate", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      allowedDomains: ["app.example.com"],
      loadAgent: async () => agent.module,
    });
    await exec(pi, { command: "navigate", url: "https://app.example.com/a" });
    await expect(
      exec(pi, { command: "navigate", url: "https://other.test/" }),
    ).rejects.toThrow(/outside this Recipe's allowed domains/);
  });

  it("configures the session with the hosts both the platform and the Recipe allow", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: {
        ...ENV,
        INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS:
          "app.example.com,other.test,*.shop.test,*.cdn.test",
      },
      allowedDomains: [
        "APP.example.com",
        "eu.shop.test",
        "*.cdn.test",
        "x.test",
      ],
      loadAgent: async () => agent.module,
    });
    await exec(pi, { command: "tabs" });
    expect(agent.connects[0]!.options).toEqual({
      allowedDomains: ["app.example.com", "eu.shop.test", "*.cdn.test"],
    });
  });

  it("intersects wildcards to the narrower entry, never the apex", () => {
    expect(intersectDomains(["*.example.com"], ["*.eu.example.com"])).toEqual([
      "*.eu.example.com",
    ]);
    expect(intersectDomains(["*.eu.example.com"], ["*.example.com"])).toEqual([
      "*.eu.example.com",
    ]);
    expect(intersectDomains(["*.example.com"], ["example.com"])).toEqual([]);
    expect(intersectDomains(["example.com"], ["*.example.com"])).toEqual([]);
    expect(intersectDomains([], ["a.test"])).toEqual(["a.test"]);
    expect(intersectDomains(["a.test"], undefined)).toEqual(["a.test"]);
    expect(intersectDomains([], undefined)).toBeUndefined();
  });

  it("fails closed when no host is allowed by both", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      allowedDomains: ["other.test"],
      loadAgent: async () => agent.module,
    });
    await expect(exec(pi, { command: "tabs" })).rejects.toThrow(
      /No host is in both/,
    );
    expect(agent.connects).toEqual([]);
  });

  it("refuses to read past a click that left the Recipe's domains", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: {
        ...ENV,
        INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS:
          "app.example.com,other.test",
      },
      allowedDomains: ["app.example.com"],
      loadAgent: async () => agent.module,
    });
    await exec(pi, { command: "navigate", url: "https://app.example.com/" });
    await expect(
      exec(pi, { command: "act", action: "click", element: "el_link_out" }),
    ).rejects.toThrow(/Tab tab_1 is outside this Recipe's allowed domains/);
    await expect(exec(pi, { command: "observe" })).rejects.toThrow(
      /navigate it to an allowed URL/,
    );
    await exec(pi, { command: "tabs" });
    // Already outside, and an allowed URL that redirects out again.
    await expect(
      exec(pi, {
        command: "navigate",
        url: "https://app.example.com/redirect-out",
      }),
    ).rejects.toThrow(/other\.test\/redirected/);
    await exec(pi, { command: "navigate", url: "https://app.example.com/b" });
    await exec(pi, { command: "observe" });
    expect(agent.calls.map((c) => c.command)).toEqual([
      "navigate",
      "act",
      "tabs",
      "navigate",
      "navigate",
      "observe",
    ]);
  });

  it("refuses a tab that was already open outside the Recipe's domains", async () => {
    const agent = agentModule([
      { tab_id: "tab_1", url: "https://other.test/private" },
      { tab_id: "tab_2", url: "https://app.example.com/" },
    ]);
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      allowedDomains: ["app.example.com"],
      loadAgent: async () => agent.module,
    });
    await expect(exec(pi, { command: "observe" })).rejects.toThrow(
      /Tab tab_1 is outside this Recipe's allowed domains/,
    );
    await expect(
      exec(pi, { command: "screenshot", tab_id: "tab_1" }),
    ).rejects.toThrow(/other\.test\/private/);
    // Someone's other tabs do not stop work in an allowed one.
    await exec(pi, { command: "observe", tab_id: "tab_2" });
    await exec(pi, { command: "navigate", url: "https://app.example.com/b" });
    await exec(pi, { command: "observe" });
    expect(agent.calls.map((c) => c.command)).toEqual([
      "observe",
      "navigate",
      "observe",
    ]);
  });

  it("refuses a session that cannot report navigations when domains are narrowed", async () => {
    const agent = agentModule();
    agent.module.BrowserSession.connect = async () => ({});
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      allowedDomains: ["app.example.com"],
      loadAgent: async () => agent.module,
    });
    await expect(exec(pi, { command: "tabs" })).rejects.toThrow(
      /reports no navigations/,
    );
  });

  it("builds a driver per run from the connected models, with the caller's inputs", async () => {
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      decision: {
        ...JEV,
        fallbacks: ["openrouter/typesafe/jev-1.14", "openai/gpt-6-luna"],
      },
      loadAgent: async () => agent.module,
    });
    const run = {
      command: "run",
      goal: "Design stays in Lisbon",
      inputs: { Destination: "Lisbon" },
    };
    await exec(pi, run, registry(["typesafe", "openai"]));
    await exec(pi, run, registry(["openrouter"]));
    expect(
      agent.drivers.map(({ models, slots }) => ({
        models: models.map((m) => `${m.provider}/${m.model}`),
        slots,
      })),
    ).toEqual([
      {
        models: ["typesafe/jev-latest", "openai/gpt-6-luna"],
        slots: { Destination: "Lisbon" },
      },
      {
        models: ["openrouter/typesafe/jev-1.14"],
        slots: { Destination: "Lisbon" },
      },
    ]);
  });

  it("asks through Pi, in JSON where TypeSafe's protocol takes it and text elsewhere", async () => {
    const asked: unknown[] = [];
    const pi = registry(["typesafe", "openai"], async (model, context) => {
      asked.push(context.questions.operation);
      return {
        api: model.api,
        provider: model.provider,
        model: model.id,
        answers: {},
        stopReason: model.provider === "openai" ? "error" : "stop",
        errorMessage: "HTTP 503",
        timestamp: 0,
        usage: { input: 7, output: 1, cacheRead: 2, cacheWrite: 0 } as never,
      };
    });
    const models = decisionModels(
      pi,
      await resolveDecisionModels(pi, {
        ...JEV,
        fallbacks: ["openai/gpt-6-luna"],
      }),
    );
    const operation = {
      type: "choice" as const,
      instructions: { goal: "g" },
      criteria: { CLICK: "Click", el_1: { role: "button" } },
    };
    const request = { state: {}, questions: { operation } };
    expect(await models[0]!.ask(request)).toMatchObject({
      usage: { inputTokens: 7, outputTokens: 1, cacheReadInputTokens: 2 },
    });
    await expect(models[1]!.ask(request)).rejects.toThrow("HTTP 503");
    expect(asked).toEqual([
      operation,
      {
        type: "choice",
        instructions: '{"goal":"g"}',
        criteria: { CLICK: "Click", el_1: '{"role":"button"}' },
      },
    ]);
  });

  it("refuses a chat model, and a list with nothing connected", async () => {
    await expect(
      resolveDecisionModels(registry(), {
        ...JEV,
        fallbacks: ["anthropic/claude-sonnet-5-5"],
      }),
    ).rejects.toThrow(/anthropic\/claude-sonnet-5-5, which is not a decision/);
    await expect(
      resolveDecisionModels(registry([]), {
        ...JEV,
        fallbacks: ["openai/gpt-6-luna"],
      }),
    ).rejects.toThrow(
      /add an API key for typesafe\/jev-latest or openai\/gpt-6-luna/,
    );
  });

  it("never gives the driver a page outside the allowed domains", async () => {
    const agent = agentModule();
    const seen: string[] = [];
    agent.module.DecisionDriver = class {
      async decide({ observation }: { observation: { url: string } }) {
        seen.push(observation.url);
        return { op: "click" };
      }
    };
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      decision: JEV,
      loadAgent: async () => agent.module,
    });
    await exec(pi, { command: "tabs" });
    const [driver] = agent.toolOptions()!.drivers!({ goal: "g" });
    const decide = (url: string) => driver!.decide({ observation: { url } });
    expect(await decide("https://app.example.com/a")).toEqual({ op: "click" });
    expect(await decide("https://other.test/private")).toMatchObject({
      op: "blocked",
      reason: expect.stringContaining("outside this Recipe's allowed domains"),
    });
    expect(seen).toEqual(["https://app.example.com/a"]);
  });

  it("starts without run when no decision model has a key, and says so", async () => {
    const start = async (keyed: string[], commands?: string[]) => {
      const pi = createMockExtensionAPI();
      registerBrowserTool(pi, {
        env: ENV,
        decision: JEV,
        ...(commands ? { commands } : {}),
      });
      const notify = vi.fn();
      await pi.emitExtensionEvent({ type: "session_start" } as never, {
        modelRegistry: registry(keyed),
        ui: { notify },
      });
      return { pi, description: tool(pi).description, notify };
    };
    const keyed = await start(["typesafe"]);
    expect(keyed.description).toContain("run {");
    expect(keyed.notify).not.toHaveBeenCalled();

    const unkeyed = await start([]);
    expect(unkeyed.description).toContain("observe {");
    expect(unkeyed.description).not.toContain("run {");
    expect(unkeyed.notify).toHaveBeenCalledWith(
      expect.stringContaining("add an API key for typesafe/jev-latest"),
      "warning",
    );

    // The host reuses the extension when it restarts the session with a key.
    await unkeyed.pi.emitExtensionEvent({ type: "session_start" } as never, {
      modelRegistry: registry(["typesafe"]),
    });
    expect(tool(unkeyed.pi).description).toContain("run {");

    // With nothing else to offer, the call itself names the missing key.
    expect((await start([], ["run"])).description).toContain("run {");
  });

  it("checks an agent's decision models at start, and lets a missing key pass", async () => {
    const agent = (model: string) =>
      ({
        manifest: { browser: {} },
        tools: ["browser"],
        modelConfig: { decision: { model } },
      }) as never;
    await assertBrowserDecision(registry([]), agent("typesafe/jev-latest"));
    await expect(
      assertBrowserDecision(registry([]), agent("anthropic/claude-sonnet-5-5")),
    ).rejects.toThrow(/not a decision model/);
  });

  it("stops a run, and the decision it waits on, when the turn is cancelled", async () => {
    const agent = agentModule();
    const signals: Array<AbortSignal | undefined> = [];
    const create = agent.module.createBrowserTool;
    agent.module.createBrowserTool = (options) => ({
      ...create(options),
      async call(input, callOptions) {
        signals.push(callOptions?.signal);
        options.drivers?.(input);
        await agent.drivers[0]!.models[0]!.ask({ state: {}, questions: {} });
      },
    });
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: ENV,
      decision: JEV,
      loadAgent: async () => agent.module,
    });
    const aborter = new AbortController();
    const pending = tool(pi).execute(
      "call-1",
      { command: "run", goal: "g" } as never,
      aborter.signal,
      undefined as never,
      {
        modelRegistry: registry(
          ["typesafe"],
          (_model, _context, options) =>
            new Promise((_resolve, reject) => {
              signals.push(options?.signal);
              options?.signal?.addEventListener("abort", () =>
                reject(new Error("cancelled")),
              );
              aborter.abort();
            }),
        ),
      } as never,
    );
    await expect(pending).rejects.toThrow("cancelled");
    expect(signals).toEqual([aborter.signal, aborter.signal]);
  });

  it("fails calls, not the session, when the task has no browser, and retries loading", async () => {
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, { env: {} });
    await expect(exec(pi, { command: "tabs" })).rejects.toThrow(
      /This task has no browser/,
    );

    let attempts = 0;
    const agent = agentModule();
    const flaky = createMockExtensionAPI();
    registerBrowserTool(flaky, {
      env: ENV,
      loadAgent: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("not yet");
        return agent.module;
      },
    });
    await expect(exec(flaky, { command: "tabs" })).rejects.toThrow("not yet");
    await exec(flaky, { command: "tabs" });
    expect(attempts).toBe(2);
  });

  it("explains a missing agent package", async () => {
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, { env: ENV });
    await expect(exec(pi, { command: "tabs" })).rejects.toThrow(
      /@introspection-sdk\/browser-agent/,
    );
  });

  it("installs only when the agent selected the tool", () => {
    const skipped = createMockExtensionAPI();
    createBrowserExtension({ tools: [], env: ENV })(skipped);
    expect(skipped.tools.has("browser")).toBe(false);
    const installed = createMockExtensionAPI();
    createBrowserExtension({ tools: ["browser"], env: ENV })(installed);
    expect(installed.tools.has("browser")).toBe(true);
  });
});

describe("a project's Kernel browser", () => {
  const HOSTED = {
    INTROSPECTION_TASK_BROWSER_PROVIDER: "kernel",
    INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS: "app.example.com,*.shop.test",
    INTROSPECTION_EGRESS_URL: "http://egress.test",
    INTROSPECTION_TOKEN: "locator-1",
  };
  const CONNECT_URL = "wss://a.kernel.sh/browser/cdp?jwt=s3cret";

  it("starts with the first command and is stopped until it is gone", async () => {
    const calls: Array<{ call: string; key: string | null; body?: unknown }> =
      [];
    let deletes = 0;
    const impl = (async (url: string, init: RequestInit) => {
      calls.push({
        call: `${init.method} ${new URL(url).pathname}`,
        key: new Headers(init.headers).get("authorization"),
        ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
      });
      if (init.method === "POST")
        return Response.json({ session_id: "k-1", cdp_ws_url: CONNECT_URL });
      if (init.method === "DELETE") {
        deletes += 1;
        return new Response(null, { status: 204 });
      }
      return deletes < 2
        ? Response.json({ session_id: "k-1" })
        : new Response("gone", { status: 404 });
    }) as unknown as typeof fetch;
    const agent = agentModule();
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env: HOSTED,
      loadAgent: async () => agent.module,
      fetch: impl,
    });

    const result = await exec(pi, { command: "tabs" });
    expect(result.details).toMatchObject({
      browser: { provider: "kernel", id: "k-1" },
    });
    expect(agent.connects[0]!.endpoint).toBe(CONNECT_URL);
    await pi.emitExtensionEvent({ type: "session_shutdown" } as never, {});

    expect(calls[0]).toEqual({
      call: "POST /browsers",
      key: "Bearer locator-1",
      body: {
        headless: false,
        timeout_seconds: 60,
        viewport: { width: 1280, height: 800 },
        network: { allowed_hosts: ["app.example.com", "*.shop.test"] },
      },
    });
    expect(calls.slice(1).map(({ call }) => call)).toEqual([
      "DELETE /browsers/k-1",
      "GET /browsers/k-1",
      "DELETE /browsers/k-1",
      "GET /browsers/k-1",
    ]);
  });

  // Recorded by scripts/record-kernel-browser.mjs.
  it("creates, reads and deletes a browser as Kernel really answers", async () => {
    const left = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "recordings/kernel-browser.json"),
        "utf8",
      ),
    ) as Exchange[];
    const { session_id: id } = left[0]!.response as { session_id: string };
    const kernel = new Kernel(
      HOSTED,
      (async (input: string, init: RequestInit) => {
        const { status, response, ...sent } = left.shift()!;
        expect({
          method: init.method,
          url: new URL(input).pathname,
          ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
        }).toEqual(sent);
        return new Response(response ? JSON.stringify(response) : null, {
          status,
        });
      }) as unknown as typeof fetch,
      0,
    );
    await expect(
      kernel.start({ allowedDomains: ["example.com", "*.example.com"] }),
    ).resolves.toMatchObject({ id });
    await expect(kernel.ended(id)).resolves.toBe(false);
    await kernel.stop(id);
    expect(left).toEqual([]);
  });
});

describe("a project's Browserbase browser", () => {
  const HOSTED = {
    INTROSPECTION_TASK_BROWSER_PROVIDER: "browserbase",
    INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS: "app.example.com,*.shop.test",
    INTROSPECTION_EGRESS_PROXY_NATIVE: "1",
    INTROSPECTION_TOKEN: "locator-1",
  };
  const CONNECT_URL = "wss://connect.usw2.browserbase.com/?signingKey=s3cret";

  function account(overrides: { status?: string; create?: Response } = {}) {
    const requests: Array<{
      method: string;
      path: string;
      key: string | null;
      body?: unknown;
    }> = [];
    let created = 0;
    const impl = (async (url: string, init: RequestInit) => {
      const method = init.method!;
      const path = new URL(url).pathname;
      requests.push({
        method,
        path,
        key: new Headers(init.headers).get("x-bb-api-key"),
        ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
      });
      if (method === "GET")
        return Response.json({ status: overrides.status ?? "RUNNING" });
      if (path !== "/v1/sessions") return Response.json({});
      created += 1;
      return (
        overrides.create ??
        Response.json({ id: `bb-${created}`, connectUrl: CONNECT_URL })
      );
    }) as unknown as typeof fetch;
    return { requests, impl };
  }

  function hostedTool(
    env: Record<string, string> = HOSTED,
    bb = account(),
    agent = agentModule(),
  ) {
    const pi = createMockExtensionAPI();
    registerBrowserTool(pi, {
      env,
      loadAgent: async () => agent.module,
      fetch: bb.impl,
    });
    return { pi, bb, agent };
  }

  it("creates one session on first use and releases it when the agent's session ends", async () => {
    const { pi, bb, agent } = hostedTool();
    expect(bb.requests).toEqual([]);

    await exec(pi, { command: "tabs" });
    await exec(pi, { command: "tabs" });

    expect(agent.connects).toEqual([
      {
        endpoint: CONNECT_URL,
        options: { allowedDomains: ["app.example.com", "*.shop.test"] },
      },
    ]);
    await pi.emitExtensionEvent({ type: "session_shutdown" } as never, {});
    await pi.emitExtensionEvent({ type: "session_shutdown" } as never, {});
    expect(bb.requests).toEqual([
      {
        method: "POST",
        path: "/v1/sessions",
        key: null,
        body: {
          browserSettings: { allowedDomains: ["app.example.com", "shop.test"] },
        },
      },
      {
        method: "POST",
        path: "/v1/sessions/bb-1",
        key: null,
        body: { status: "REQUEST_RELEASE" },
      },
    ]);
  });

  it("sends the session locator where the provider lane swaps it for the key", async () => {
    const { pi, bb } = hostedTool({
      ...HOSTED,
      INTROSPECTION_EGRESS_PROXY_NATIVE: "",
      INTROSPECTION_EGRESS_URL: "http://egress.test",
    });
    await exec(pi, { command: "tabs" });
    expect(bb.requests[0]!.key).toBe("locator-1");
  });

  it("reaches Browserbase only through an egress that holds the key", async () => {
    const { pi, bb } = hostedTool({
      INTROSPECTION_TASK_BROWSER_PROVIDER: "browserbase",
    });
    await expect(exec(pi, { command: "tabs" })).rejects.toThrow(
      /needs the Introspection cloud egress/,
    );
    expect(bb.requests).toEqual([]);
  });

  it("reports what Browserbase refused", async () => {
    const { pi } = hostedTool(
      HOSTED,
      account({ create: new Response("no such key", { status: 401 }) }),
    );
    await expect(exec(pi, { command: "tabs" })).rejects.toThrow(
      "Browserbase answered 401 when creating a session: no such key",
    );
  });

  it("releases a session it cannot connect to, without repeating the signed address", async () => {
    const agent = agentModule();
    agent.module.BrowserSession.connect = async (endpoint) => {
      throw new Error(`socket closed: ${endpoint}`);
    };
    const { pi, bb } = hostedTool(HOSTED, account(), agent);
    const failure = await exec(pi, { command: "tabs" }).then(
      () => undefined,
      (err: Error) => err,
    );
    expect(failure?.message).toBe(
      "Could not connect to Browserbase session bb-1: socket closed: its connect URL",
    );
    expect(failure?.cause).toBeUndefined();
    expect(bb.requests.at(-1)).toMatchObject({ path: "/v1/sessions/bb-1" });
  });

  it.each([
    ["TIMED_OUT", /session ended/, 2],
    ["RUNNING", /element is stale/, 1],
  ])(
    "after a failed call, starts again only if the session is over (%s)",
    async (status, message, connections) => {
      const agent = agentModule();
      const create = agent.module.createBrowserTool;
      let fail = true;
      agent.module.createBrowserTool = (options) => {
        const real = create(options);
        return {
          ...real,
          async call(input) {
            if (fail) throw new Error("element is stale");
            return real.call(input);
          },
        };
      };
      const { pi } = hostedTool(HOSTED, account({ status }), agent);
      await expect(exec(pi, { command: "tabs" })).rejects.toThrow(message);
      fail = false;
      await exec(pi, { command: "tabs" });
      expect(agent.connects).toHaveLength(connections);
    },
  );

  it("starts again when the session ended before its tabs could be read", async () => {
    const agent = agentModule();
    const connect = agent.module.BrowserSession.connect;
    let gone = true;
    agent.module.BrowserSession.connect = async (...args) => {
      const session = await connect(...args);
      const tabList = session.tabList!;
      return {
        ...session,
        tabList: async () => {
          if (gone) throw new Error("connection closed");
          return tabList();
        },
      };
    };
    const { pi } = hostedTool(HOSTED, account({ status: "TIMED_OUT" }), agent);
    await expect(exec(pi, { command: "observe" })).rejects.toThrow(
      /session ended/,
    );
    gone = false;
    await exec(pi, { command: "navigate", url: "https://app.example.com/" });
    expect(agent.connects).toHaveLength(2);
  });

  it("uses the browser service before anything that gives the browser itself", async () => {
    const pi = createMockExtensionAPI();
    const agent = agentModule();
    const refused = {
      connect: async () => {
        throw new Error("CDP was used");
      },
    };
    const service = "http://browser.introspection.internal:8889/v1/browser";
    const register = (module: BrowserAgentModule) =>
      registerBrowserTool(pi as never, {
        env: {
          ...ENV,
          INTROSPECTION_TASK_BROWSER_SERVICE_URL: service,
          INTROSPECTION_TOKEN: "locator",
        },
        loadAgent: async () => module,
      });
    register({
      ...agent.module,
      BrowserSession: refused,
      RemoteBrowserSession: agent.module.BrowserSession,
    });
    await exec(pi, { command: "navigate", url: "https://app.example.com/" });
    expect(agent.connects).toEqual([
      {
        endpoint: service,
        options: {
          allowedDomains: ["app.example.com", "*.shop.test"],
          headers: { Authorization: "Bearer locator" },
        },
      },
    ]);

    const older = createMockExtensionAPI();
    registerBrowserTool(older as never, {
      env: { ...ENV, INTROSPECTION_TASK_BROWSER_SERVICE_URL: service },
      loadAgent: async () => agent.module,
    });
    await expect(exec(older, { command: "tabs" })).rejects.toThrow(
      /cannot use this task's browser service/,
    );
  });

  it.each([
    ["browser-token", { Authorization: "Bearer browser-token" }],
    [undefined, undefined],
  ])(
    "sends the browser's own token when it has one",
    async (token, headers) => {
      const pi = createMockExtensionAPI();
      const agent = agentModule();
      registerBrowserTool(pi as never, {
        env: {
          ...ENV,
          INTROSPECTION_TOKEN: "locator",
          INTROSPECTION_TASK_BROWSER_TOKEN: token,
        },
        loadAgent: async () => agent.module,
      });
      await exec(pi, { command: "navigate", url: "https://app.example.com/" });
      expect(agent.connects[0]!.options).toEqual({
        allowedDomains: ["app.example.com", "*.shop.test"],
        ...(headers ? { headers } : {}),
      });
    },
  );

  describe("a browser task, started on demand", () => {
    const service = "http://browser.introspection.internal/v1/browser/commands";
    const ON_DEMAND = {
      INTROSPECTION_TASK_BROWSER_SERVICE_URL: service,
      INTROSPECTION_TASK_BROWSER_ON_DEMAND: "true",
      INTROSPECTION_TASK_BROWSER_ALLOWED_DOMAINS: "app.example.com",
      INTROSPECTION_BASE_API_URL: "https://dp.example/",
      INTROSPECTION_TOKEN: "locator",
    };

    function platform({ status = "running", error = "" } = {}) {
      const requests: string[] = [];
      const state = { status, error, up: true };
      let created = 0;
      const impl = (async (url: string, init: RequestInit) => {
        expect(new Headers(init.headers).get("authorization")).toBe(
          "Bearer locator",
        );
        if (url === service)
          return new Response("{}", { status: state.up ? 200 : 503 });
        requests.push(
          `${init.method} ${url}${init.body ? ` ${init.body as string}` : ""}`,
        );
        if (url.endsWith("/archive"))
          return new Response(null, { status: 204 });
        const task = {
          id: `b-${init.method === "GET" ? created : ++created}`,
          status: state.status,
          metadata: { error: state.error },
        };
        return Response.json(init.method === "GET" ? task : { task });
      }) as unknown as typeof fetch;
      return { requests, state, impl };
    }

    function onDemand(dp = platform(), agent = agentModule()) {
      const pi = createMockExtensionAPI();
      const module = {
        ...agent.module,
        RemoteBrowserSession: agent.module.BrowserSession,
      };
      registerBrowserTool(pi, {
        env: ON_DEMAND,
        loadAgent: async () => module,
        fetch: dp.impl,
      });
      return { pi, dp, agent, module };
    }

    it("names the recording a browser task makes of itself", async () => {
      const pi = createMockExtensionAPI();
      const agent = agentModule();
      registerBrowserTool(pi, {
        env: ON_DEMAND,
        loadAgent: async () => ({
          ...agent.module,
          RemoteBrowserSession: agent.module.BrowserSession,
        }),
        fetch: platform().impl,
        recording: { dir: "/unused" },
      });
      const result = (await exec(pi, { command: "observe" })) as {
        details: { browser_session: string };
      };
      expect(result.details.browser_session).toBe("b-1");
    });

    it("starts on the first command, names itself to the host, and is archived at the end", async () => {
      const { pi, dp, agent } = onDemand();
      expect(dp.requests).toEqual([]);

      const first = (await exec(pi, { command: "observe" })) as {
        content: Array<{ text: string }>;
        details: { browser: { provider: string; id: string } };
      };
      await exec(pi, { command: "tabs" });
      await pi.emitExtensionEvent({ type: "session_shutdown" } as never, {});

      expect(first.details.browser).toEqual({
        provider: "introspection",
        id: "b-1",
      });
      expect(JSON.stringify(first.content)).not.toContain("b-1");
      expect(dp.requests).toEqual([
        'POST https://dp.example/v1/tasks {"kind":"browser"}',
        "POST https://dp.example/v1/tasks/b-1/archive {}",
      ]);
      expect(agent.connects).toEqual([
        {
          endpoint: service,
          options: {
            allowedDomains: ["app.example.com"],
            headers: { Authorization: "Bearer locator" },
          },
        },
      ]);
    });

    it("starts none for a site the Recipe does not allow", async () => {
      const { pi, dp } = onDemand();
      await expect(
        exec(pi, { command: "navigate", url: "https://elsewhere.test/" }),
      ).rejects.toThrow("outside this Recipe's allowed domains");
      expect(dp.requests).toEqual([]);
    });

    it("says why a browser did not start", async () => {
      const dp = platform({ status: "failed", error: "Browserbase is full" });
      dp.state.up = false;
      await expect(exec(onDemand(dp).pi, { command: "tabs" })).rejects.toThrow(
        "The browser did not start: Browserbase is full",
      );
    });

    it("archives a browser still starting when the turn is cancelled", async () => {
      const { pi, dp } = onDemand();
      dp.state.up = false;
      const turn = new AbortController();
      const waiting = exec(pi, { command: "tabs" }, undefined, turn.signal);
      await vi.waitFor(() =>
        expect(dp.requests.at(-1)).toBe("GET https://dp.example/v1/tasks/b-1"),
      );
      turn.abort();
      await expect(waiting).rejects.toThrow(/abort/i);
      expect(dp.requests.at(-1)).toBe(
        "POST https://dp.example/v1/tasks/b-1/archive {}",
      );

      dp.state.up = true;
      const next = (await exec(pi, { command: "tabs" })) as {
        details: { browser: { id: string } };
      };
      expect(next.details.browser.id).toBe("b-2");
    });

    it("gives up at once while the platform is creating a browser, and archives it before the next", async () => {
      const dp = platform();
      let created = () => {};
      const creating = new Promise<void>((resolve) => (created = resolve));
      const pi = onDemand({
        ...dp,
        impl: (async (url: string, init: RequestInit) => {
          const response = await dp.impl(url, init);
          if (init.body === '{"kind":"browser"}') await creating;
          return response;
        }) as unknown as typeof fetch,
      }).pi;
      const turn = new AbortController();
      const waiting = exec(pi, { command: "tabs" }, undefined, turn.signal);
      await vi.waitFor(() => expect(dp.requests).toHaveLength(1));
      turn.abort();
      await expect(waiting).rejects.toThrow(/abort/i);
      expect(dp.requests).toHaveLength(1);

      const next = exec(pi, { command: "tabs" });
      created();
      expect(
        ((await next) as { details: { browser: { id: string } } }).details
          .browser.id,
      ).toBe("b-2");
      expect(dp.requests).toEqual([
        'POST https://dp.example/v1/tasks {"kind":"browser"}',
        "POST https://dp.example/v1/tasks/b-1/archive {}",
        'POST https://dp.example/v1/tasks {"kind":"browser"}',
      ]);
    });

    // Recorded by scripts/record-browser-task.mjs.
    it("starts, reads and archives a browser as the platform really answers", async () => {
      const left = JSON.parse(
        readFileSync(
          join(import.meta.dirname, "recordings/browser-task.json"),
          "utf8",
        ),
      ) as Exchange[];
      const id = (left[0]!.response as { task: { id: string } }).task.id;
      vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1_000 });
      const browser = new IntrospectionBrowser(ON_DEMAND, (async (
        input: string,
        init: RequestInit,
      ) => {
        const url = input === service ? "browser" : new URL(input).pathname;
        // Nothing listens until the recording has it answer.
        if (url === "browser" && left[0]?.url !== url)
          throw new TypeError("fetch failed");
        const { status, response, ...sent } = left.shift()!;
        expect({
          method: init.method,
          url,
          ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
        }).toEqual(sent);
        return new Response(response ? JSON.stringify(response) : null, {
          status,
        });
      }) as unknown as typeof fetch);
      try {
        await expect(browser.start()).resolves.toMatchObject({
          id,
          endpoint: service,
        });
        await expect(browser.ended(id)).resolves.toBe(false);
        await browser.stop(id);
        await expect(browser.ended(id)).resolves.toBe(true);
        expect(left).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("starts another once the last one idled out", async () => {
      const { pi, dp, module } = onDemand();
      const create = module.createBrowserTool;
      let gone = false;
      module.createBrowserTool = (options) => {
        const real = create(options);
        return {
          ...real,
          async call(input) {
            if (gone) throw new Error("the browser service answered 503");
            return real.call(input);
          },
        };
      };
      await exec(pi, { command: "tabs" });
      gone = true;
      dp.state.status = "completed";
      await expect(exec(pi, { command: "tabs" })).rejects.toThrow(
        /session ended, and its pages with it/,
      );
      gone = false;
      dp.state.status = "running";
      const next = (await exec(pi, { command: "tabs" })) as {
        details: { browser: { provider: string; id: string } };
      };
      expect(next.details.browser.id).toBe("b-2");
    });
  });

  it("refuses a provider it does not know", () => {
    expect(() =>
      resolveBrowserConfig({ INTROSPECTION_TASK_BROWSER_PROVIDER: "other" }),
    ).toThrow(/Unknown browser provider: other/);
  });
});

describe("pi.browser declaration", () => {
  function recipe(browser: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), "recipe-browser-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "browser-test",
        version: "0.1.0",
        pi: { agents: ["agents/*.yaml"], browser },
      }),
    );
    return dir;
  }

  it("parses commands, allowed domains and profile", async () => {
    const manifest = readPiPackageManifest(
      recipe({
        commands: ["observe", "act"],
        allowedDomains: ["app.example.com"],
        profile: "optional",
      }),
    );
    expect(manifest.browser).toEqual({
      commands: ["observe", "act"],
      allowedDomains: ["app.example.com"],
      profile: "optional",
    });
    expect(
      readPiPackageManifest(
        recipe({ allowedDomains: [" APP.Example.com ", "*.Shop.TEST."] }),
      ).browser,
    ).toEqual({ allowedDomains: ["app.example.com", "*.shop.test"] });
    const resources = { requests: { cpu: "2", memory: "6Gi" } };
    const sized = readPiPackageManifest(recipe({ resources }));
    expect(sized.browser).toEqual({ resources });
    expect(
      validatePiPackageManifest(sized).findings.filter(
        (f) => f.code === "pi.browser_invalid",
      ),
    ).toEqual([]);
    expect(readPiPackageManifest(recipe({})).browser).toEqual({});
    expect(readPiPackageManifest(recipe(undefined)).browser).toBeUndefined();
  });

  it("accepts host names in any case, and wildcards", () => {
    const report = validatePiPackageManifest(
      readPiPackageManifest(
        recipe({
          allowedDomains: [" APP.example.com", "*.shop.test", "localhost"],
        }),
      ),
    );
    expect(
      report.findings.filter((f) => f.code === "pi.browser_invalid"),
    ).toEqual([]);
  });

  it("reports malformed declarations", async () => {
    for (const [browser, message] of [
      [[], "must be an object"],
      [{ commands: ["teleport"] }, "unknown command(s): teleport"],
      [{ commands: ["act", "act"] }, "unique non-empty strings"],
      [{ allowedDomains: [""] }, "allowedDomains must be"],
      [
        { allowedDomains: ["app.example.com", " APP.example.com"] },
        "compared case-insensitively",
      ],
      [{ allowedDomains: ["https://app.example.com"] }, "without a scheme"],
      [{ allowedDomains: ["app.example.com:443"] }, "without a scheme"],
      [{ allowedDomains: ["*"] }, "without a scheme"],
      [{ allowedDomains: [] }, "at least one host"],
      [{ profile: "sometimes" }, "profile must be one of"],
      [{ profile: "required" }, "profile must be one of"],
      [{ recording: "always" }, "recording must be one of"],
      [{ resources: {} }, "resources must be"],
      [{ resources: { requests: { cpu: "lots" } } }, "resources must be"],
      [{ resources: { requests: { storage: "10Gi" } } }, "resources must be"],
      [
        { resources: { requests: { cpu: "2" }, limits: { cpu: "2" } } },
        "resources must be",
      ],
      [{ backend: "sidecar" }, "unknown field(s): backend"],
    ] as const) {
      const report = validatePiPackageManifest(
        readPiPackageManifest(recipe(browser)),
      );
      const found = report.findings
        .filter((f) => f.code === "pi.browser_invalid")
        .map((f) => f.message);
      expect(
        found.some((m) => m.includes(message)),
        `${JSON.stringify(browser)} -> ${found}`,
      ).toBe(true);
    }
  });

  it("records only for a Recipe that opts in, where the host allows it", () => {
    const loads = (recording: string | undefined, host?: string) => {
      const { extension } = loadRecipeBrowser(
        readPiPackageManifest(recipe(recording ? { recording } : {})).browser,
        ["browser"],
        { env: { ...ENV, INTROSPECTION_TASK_BROWSER_RECORDING: host } },
      );
      const hooks: string[] = [];
      void extension!.factory({
        registerTool: () => undefined,
        on: (event: string) => hooks.push(event),
      } as never);
      return hooks.includes("agent_settled");
    };
    expect(loads("full")).toBe(false);
    expect(loads("full", "true")).toBe(true);
    expect(loads("masked", "true")).toBe(true);
    expect(loads("full", "false")).toBe(false);
    expect(loads("none")).toBe(false);
    expect(loads(undefined, "true")).toBe(false);
  });

  it("keeps recordings in the working directory unless told where", () => {
    const allowed = { INTROSPECTION_TASK_BROWSER_RECORDING: "true" };
    expect(browserRecordingsDir({}, "/work")).toBeUndefined();
    expect(browserRecordingsDir(allowed, "/work")).toBe("/work/recordings");
    expect(
      browserRecordingsDir(
        { ...allowed, INTROSPECTION_RUNTIME_RECORDINGS_DIR: "/elsewhere" },
        "/work",
      ),
    ).toBe("/elsewhere");
  });

  it("offers run where the agent, the Recipe and its commands all allow it", () => {
    expect(offersBrowserRun({}, ["browser"], JEV)).toBe(true);
    expect(offersBrowserRun({ commands: ["run"] }, ["browser"], JEV)).toBe(
      true,
    );
    expect(offersBrowserRun({ commands: ["act"] }, ["browser"], JEV)).toBe(
      false,
    );
    expect(offersBrowserRun({}, ["read"], JEV)).toBe(false);
    expect(offersBrowserRun(undefined, ["browser"], JEV)).toBe(false);
    expect(offersBrowserRun({}, ["browser"], undefined)).toBe(false);
  });

  it("loads the browser as a connector when an agent selects it", async () => {
    const manifest = readPiPackageManifest(recipe({ commands: ["observe"] }));
    const loaded = await loadRecipeConnectors(manifest, ["browser"], {
      recipeDir: manifest.path,
      env: ENV,
    });
    expect(loaded.loadout).toEqual({
      toolNames: ["browser"],
      initialActiveToolNames: ["browser"],
      deferredToolNames: [],
      scriptOnlyToolNames: [],
    });
    expect(loaded.extensions.map((e) => e.owner)).toEqual(["<browser>"]);
    const pi = createMockExtensionAPI();
    await loaded.extensions[0]!.factory(pi);
    expect(pi.tools.has("browser")).toBe(true);

    expect(
      (
        await loadRecipeConnectors(manifest, ["read"], {
          recipeDir: manifest.path,
          env: ENV,
        })
      ).extensions,
    ).toEqual([]);
    const disabled = readPiPackageManifest(recipe({ commands: [] }));
    expect(
      (
        await loadRecipeConnectors(disabled, ["browser"], {
          recipeDir: disabled.path,
        })
      ).extensions,
    ).toEqual([]);
  });
});
