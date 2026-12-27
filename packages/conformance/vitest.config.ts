import { defineConfig } from "vitest/config";

// On AWS a test waits out the edge's consistency window after each change.
const onAws = process.env.CONFORMANCE_TARGET === "aws";

export default defineConfig({
  test: {
    // One deployment is shared: run files one after another, tests in order.
    fileParallelism: false,
    testTimeout: onAws ? 20 * 60_000 : 60_000,
    hookTimeout: onAws ? 20 * 60_000 : 120_000,
  },
});
