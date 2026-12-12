import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { mcpToolName } from "../src/mcp/pi-client.js";
import { writeFixtureRecipe } from "../src/test-utils.js";
import { startHelloMcp } from "./helpers/hello-mcp.js";

const REPO = resolve(import.meta.dirname, "..");
// The package's `bin`, beside its main entry (dist/index.js).
const PI_CLI = join(
  dirname(
    fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
  ),
  "bundle",
  "cli.js",
);
const ECHO = mcpToolName("hello-mcp", "echo");

/** One chat-completions stream: the chunks, then `[DONE]`. */
function stream(chunks: object[]): string {
  return [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"]
    .map((data) => `data: ${data}\n\n`)
    .join("");
}

function chunk(delta: object, finish: string | null): object {
  return {
    id: "fake",
    object: "chat.completion.chunk",
    created: 0,
    model: "fake-1",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

/** An OpenAI-compatible endpoint answering each request with the next scripted stream. */
async function startFakeModel(replies: string[]): Promise<{
  baseUrl: string;
  requests: number;
  close(): Promise<void>;
}> {
  const state = { requests: 0 };
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const reply = replies[Math.min(state.requests, replies.length - 1)];
      state.requests += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(reply);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return state.requests;
    },
    close: () => new Promise((done) => server.close(() => done())),
  };
}

function runPi(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [PI_CLI, ...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
    child.on("error", fail);
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

describe("the pi CLI with Recipes installed as a package", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  // The CLI loads package extensions before its built-in MCP extension, which
  // an in-process session builds in whatever order the test chooses.
  it("connects a codemode server and runs a script against it", async () => {
    const recipe = writeFixtureRecipe({
      manifestPi: {
        mcp: {
          servers: [
            { id: "hello-mcp", required: true, tools: { include: ["*"] } },
          ],
        },
      },
      agentExtras: [
        "mcp:",
        "  mode: codemode",
        "  servers:",
        "    hello-mcp:",
        '      include: ["echo"]',
      ],
    });
    cleanups.push(recipe.cleanup);
    const agentYaml = join(recipe.recipeDir, "agents", "agent.yaml");
    writeFileSync(
      agentYaml,
      readFileSync(agentYaml, "utf8").replace(
        "anthropic/claude-haiku-5-5",
        "fake/fake-1",
      ),
    );
    const hello = await startHelloMcp();
    cleanups.push(() => hello.close());
    const bindings = join(recipe.recipeDir, ".pi-bindings.json");
    writeFileSync(
      bindings,
      JSON.stringify({
        servers: [
          { id: "hello-mcp", transport: "streamable_http", url: hello.url },
        ],
      }),
    );

    const code = `const a = await tools.${ECHO}({ message: "from the pi CLI" }); return a.content[0].text;`;
    const model = await startFakeModel([
      stream([
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: {
                  name: "codemode",
                  arguments: JSON.stringify({ code }),
                },
              },
            ],
          },
          null,
        ),
        chunk({}, "tool_calls"),
      ]),
      stream([
        chunk({ role: "assistant", content: "done" }, null),
        chunk({}, "stop"),
      ]),
    ]);
    cleanups.push(() => model.close());

    const agentDir = mkdtempSync(join(tmpdir(), "pi-cli-agent-"));
    cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          fake: {
            baseUrl: model.baseUrl,
            api: "openai-completions",
            apiKey: "fake",
            models: [{ id: "fake-1" }],
          },
        },
      }),
    );
    const env = {
      ...process.env,
      PI_RECIPES_MCP_LOCAL_CONFIG: bindings,
      PI_RECIPES_MCP_CONNECT_TIMEOUT_MS: "20000",
    };
    const install = spawnSync(
      process.execPath,
      [PI_CLI, "--agent-dir", agentDir, "install", REPO],
      { env, encoding: "utf8" },
    );
    expect(install.status, install.stderr).toBe(0);

    const run = await runPi(
      [
        "--agent-dir",
        agentDir,
        "--recipe",
        recipe.recipeDir,
        "--agent",
        "agent",
        "--no-session",
        "--mode",
        "json",
        "--print",
        "go",
      ],
      { cwd: recipe.workspaceDir, env },
    );

    expect(run.stderr).not.toContain("did not connect");
    expect(run.code, run.stderr).toBe(0);
    expect(hello.calls).toEqual([
      { name: "echo", arguments: { message: "from the pi CLI" } },
    ]);
    expect(run.stdout).toContain("Echo: from the pi CLI");
    expect(model.requests).toBe(2);
  }, 90_000);
});
