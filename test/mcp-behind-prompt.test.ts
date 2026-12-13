import { describe, expect, it } from "vitest";

import {
  hideServersBehindTools,
  hideServersBehindToolsInMessages,
} from "../src/mcp/pi-client.js";

const INTRO =
  'Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:';
const BEHIND = [{ id: "crm", behind: ["mail"] }];

function codemode(...lines: string[]): Record<string, string> {
  return {
    codemode: ["<codemode>", ...lines, "</codemode>"].join("\n"),
  };
}

describe("hideServersBehindTools", () => {
  it.each([
    "- mcp__crm",
    "- mcp__crm (connecting: its tools are not listed yet; a call to one by name waits for it)",
    "- mcp__crm: The CRM",
  ])(
    "leaves a server behind a tool out of the codemode section: %s",
    (line) => {
      const sections = codemode(INTRO, line, "- mcp__docs: Docs");

      hideServersBehindTools(sections, BEHIND);

      expect(sections.codemode).toBe(
        ["<codemode>", INTRO, "- mcp__docs: Docs", "</codemode>"].join("\n"),
      );
    },
  );

  it("keeps a server whose namespace only starts with a hidden one", () => {
    const sections = codemode(INTRO, "- mcp__crm", "- mcp__crmx");

    hideServersBehindTools(sections, BEHIND);

    expect(sections.codemode).toBe(
      ["<codemode>", INTRO, "- mcp__crmx", "</codemode>"].join("\n"),
    );
  });

  it("drops the namespaces intro once no namespace is left, and keeps the rest", () => {
    const sections = codemode(
      "Tools scripts can call: read, bash",
      INTRO,
      "- mcp__crm",
    );

    hideServersBehindTools(sections, BEHIND);

    expect(sections.codemode).toBe(
      ["<codemode>", "Tools scripts can call: read, bash", "</codemode>"].join(
        "\n",
      ),
    );
  });

  it("matches a server id with dashes by Pi's namespace", () => {
    const sections = codemode(INTRO, "- mcp__hello_mcp", "- mcp__docs");

    hideServersBehindTools(sections, [{ id: "hello-mcp", behind: ["mail"] }]);

    expect(sections.codemode).not.toContain("hello_mcp");
    expect(sections.codemode).toContain("- mcp__docs");
  });

  it("rebuilds the mcp_servers section for the servers it keeps, and drops an empty one", () => {
    const sections = {
      mcp_servers: [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.",
        "- mcp__crm (codemode)",
        "- mcp__docs (codemode)",
      ].join("\n"),
    };

    hideServersBehindTools(sections, BEHIND);

    expect(sections.mcp_servers).toBe(
      [
        "MCP servers whose tools are not declared to you. Call the tools of `codemode` servers from codemode scripts.",
        "- mcp__docs (codemode)",
      ].join("\n"),
    );

    const only: Record<string, string> = {
      mcp_servers:
        "MCP servers whose tools are not declared to you.\n- mcp__crm (codemode)",
    };
    hideServersBehindTools(only, BEHIND);
    expect(only).not.toHaveProperty("mcp_servers");
  });

  it("changes nothing without a server behind a tool", () => {
    const sections = codemode(INTRO, "- mcp__crm");
    const before = { ...sections };

    hideServersBehindTools(sections, [{ id: "crm" }]);

    expect(sections).toEqual(before);
  });
});

describe("hideServersBehindToolsInMessages", () => {
  const system = (codemodeLines: string[]) => ({
    role: "system",
    content: "",
    sections: {
      preamble: "Prompt",
      codemode: ["<codemode>", ...codemodeLines, "</codemode>"].join("\n"),
    },
  });

  it("hides the server in a request's system messages, leaving the rest", () => {
    const user = { role: "user", content: "hi" };
    const [hidden, kept] = hideServersBehindToolsInMessages(
      [system([INTRO, "- mcp__crm", "- mcp__docs"]), user],
      BEHIND,
    );
    expect(hidden).toEqual(system([INTRO, "- mcp__docs"]));
    expect(kept).toBe(user);
  });

  it("drops the codemode section when no namespace is left", () => {
    const [hidden] = hideServersBehindToolsInMessages(
      [system([INTRO, "- mcp__crm"])],
      BEHIND,
    );
    expect(hidden?.sections).toEqual({ preamble: "Prompt" });
  });

  it("returns the same messages when nothing is hidden, keeping a cached prefix", () => {
    const messages = [system([INTRO, "- mcp__docs"])];
    expect(hideServersBehindToolsInMessages(messages, BEHIND)).toBe(messages);
    expect(hideServersBehindToolsInMessages(messages, [])).toBe(messages);
  });
});
