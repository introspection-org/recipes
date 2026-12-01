import type { NextConfig } from "next";
import { withDurableHarness } from "durable-harness/next";

const nextConfig: NextConfig = {
  // Pi loads `node:fs`, `node:os` and `node:path` through a computed specifier
  // a bundler cannot follow, so these packages are left for Node to load.
  serverExternalPackages: [
    "@earendil-works/chord",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-durable",
  ],
};

export default withDurableHarness(nextConfig);
