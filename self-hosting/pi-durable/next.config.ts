import type { NextConfig } from "next";
import { withDurableHarness } from "durable-harness/next";

const nextConfig: NextConfig = {};

export default withDurableHarness(nextConfig);
