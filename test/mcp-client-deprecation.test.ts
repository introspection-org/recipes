import { expect, it, vi } from "vitest";

import {
  MCP_CLIENT_ENV,
  MCPORTER_DEPRECATION,
  usesPiMcpClient,
} from "../src/mcp/pi-runtime.js";

it("warns once per process that mcporter is deprecated", () => {
  const write = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(() => true);
  try {
    usesPiMcpClient({});
    expect(write).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++)
      expect(usesPiMcpClient({ [MCP_CLIENT_ENV]: "mcporter" })).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(`${MCPORTER_DEPRECATION}\n`);
  } finally {
    write.mockRestore();
  }
});
