import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./app.js";
import { ApiError } from "./errors.js";
import type { Registry } from "./ports.js";
import { ACCESS_TOKEN_PATTERN, hashToken } from "./tokens.js";

/** Same error for a missing, malformed, unknown or revoked token. */
export function unauthenticated(): ApiError {
  return new ApiError("unauthenticated", "A valid access token is required.", {
    headers: { "WWW-Authenticate": "Bearer" },
  });
}

/**
 * Bearer authentication with personal access tokens. The upload endpoint is
 * exempt: its token in the URL is the credential.
 */
export function bearerAuth(
  registry: Registry,
  clock: () => Date,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.req.path.startsWith("/v1/uploads/")) return next();
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header);
    const token = match?.[1];
    if (!token || !ACCESS_TOKEN_PATTERN.test(token)) throw unauthenticated();
    const tokenHash = hashToken(token);
    const user = await registry.findUserByTokenHash(tokenHash, {
      now: clock(),
    });
    if (!user) throw unauthenticated();
    c.set("user", user);
    c.set("tokenId", tokenHash.slice(0, 32));
    await next();
  };
}
