import { afterEach, describe, expect, it } from "vitest";
import type { RecipeSessionHandle } from "../src/session.js";
import {
  agentYaml,
  answer,
  recipeSessions,
  text,
} from "./helpers/recipe-session.js";

/** Answers every request with "summary", recording each request's messages. */
function script(handle: RecipeSessionHandle, requests: string[]): void {
  answer(
    handle,
    () => text("summary"),
    (context) => requests.push(JSON.stringify(context.messages)),
  );
}

describe("session.compaction", () => {
  const sessions = recipeSessions();
  afterEach(() => sessions.dispose());

  const open = (compaction: string[]): Promise<RecipeSessionHandle> =>
    sessions.open(
      sessions.fixture(
        agentYaml("[]", [
          "session:",
          "  compaction:",
          ...compaction.map((line) => `    ${line}`),
        ]),
      ),
    );

  async function compactAfterTwoTurns(
    handle: RecipeSessionHandle,
    customInstructions?: string,
  ): Promise<string> {
    const requests: string[] = [];
    script(handle, requests);
    await handle.session.prompt("first question");
    await handle.session.prompt("second question");
    requests.length = 0;
    await handle.session.compact(customInstructions);
    return requests.join("\n");
  }

  it("resolves each token setting through the model override, then the block", async () => {
    const handle = await open([
      "reserve_tokens: 16384",
      "keep_recent_tokens: 20000",
      "model_overrides:",
      "  anthropic/claude-haiku-5-5:",
      "    reserve_tokens: 65536",
      "  anthropic/Claude-Sonnet-4-5:",
      "    keep_recent_tokens: 1",
    ]);
    const settings = handle.session.settingsManager;

    expect(settings.getCompactionSettings(handle.session.model)).toEqual({
      enabled: true,
      reserveTokens: 65536,
      keepRecentTokens: 20000,
    });
    expect(settings.getCompactionSettings()).toEqual({
      enabled: true,
      reserveTokens: 16384,
      keepRecentTokens: 20000,
    });
  });

  it("gives every compaction the authored instructions", async () => {
    const handle = await open([
      "keep_recent_tokens: 1",
      "instructions: Keep every open decision.",
    ]);

    const request = await compactAfterTwoTurns(handle);

    expect(request).toContain("Additional focus: Keep every open decision.");
  });

  it("adds a manual compaction's instructions after the authored ones", async () => {
    const handle = await open([
      "keep_recent_tokens: 1",
      "instructions: Keep every open decision.",
    ]);

    const request = await compactAfterTwoTurns(handle, "Name the files.");

    expect(request).toContain(
      String.raw`Additional focus: Keep every open decision.\n\nName the files.`,
    );
  });

  it("leaves Pi's summary unchanged without instructions", async () => {
    const handle = await open(["keep_recent_tokens: 1"]);

    expect(await compactAfterTwoTurns(handle)).not.toContain(
      "Additional focus",
    );
    const session = await open(["keep_recent_tokens: 1"]);
    expect(await compactAfterTwoTurns(session, "Name the files.")).toContain(
      "Additional focus: Name the files.",
    );
  });
});
