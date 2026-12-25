import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // One deployment is shared: run files one after another, tests in order.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
