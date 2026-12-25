import type { Adapters } from "./ports.js";

export * from "./ports.js";
export * from "./limits.js";

/**
 * Placeholder for the Hono app factory. The real server will expose the
 * routes described in spec/openapi.yaml and run on Lambda, Node or Workers.
 */
export function createServer(_adapters: Adapters): never {
  throw new Error("dropsite server: not implemented yet");
}
