import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

const rects = (path: string) =>
  readFileSync(new URL(path, import.meta.url), "utf8")
    .match(/<rect [^>]*>/g)
    ?.map((rect) => rect.replace(/\s*\/>$/, ""));

it("draws the package's icon in the Pi Roam plugin", () => {
  expect(rects("../icon.svg")).toHaveLength(2);
  expect(rects("../src/roam/plugin/web.tsx")).toEqual(rects("../icon.svg"));
});
