import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { OUTPUTS_DIR_ENV, outputsDir } from "../src/outputs.js";

describe("outputsDir", () => {
  it("is outputs/ under the working directory by default", () => {
    expect(outputsDir("/work", {})).toBe(join("/work", "outputs"));
  });

  it("is the folder the runtime names", () => {
    expect(outputsDir("/work", { [OUTPUTS_DIR_ENV]: "/persisted/out" })).toBe(
      "/persisted/out",
    );
    expect(outputsDir("/work", { [OUTPUTS_DIR_ENV]: "out" })).toBe(
      resolve("/work", "out"),
    );
  });

  it("ignores an empty value", () => {
    expect(outputsDir("/work", { [OUTPUTS_DIR_ENV]: "" })).toBe(
      join("/work", "outputs"),
    );
  });
});
