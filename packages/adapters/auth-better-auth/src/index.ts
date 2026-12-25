import type { Auth } from "@dropsite/server";

/** Auth adapter for Better Auth (managed or self-hosted). Not implemented yet. */
export function createAuthBetterAuthAdapter(_options: Record<string, unknown> = {}): Auth {
  throw new Error("@dropsite/adapter-auth-better-auth: not implemented yet");
}
