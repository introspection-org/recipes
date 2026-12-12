import type { NextConfig } from "next";
import { withDurableHarness } from "durable-harness/next";

const nextConfig: NextConfig = {
  // Left for Node to load: Pi reaches `node:fs`, `node:os` and `node:path`
  // through a computed specifier a bundler cannot follow, and code mode's
  // QuickJS `.wasm` has WASI imports a bundler cannot resolve.
  serverExternalPackages: [
    "@earendil-works/chord",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-codemode",
    "@earendil-works/pi-durable",
    "@earendil-works/pi-mcp",
    "quickjs-wasi",
  ],
};

export default withDurableHarness(nextConfig);
