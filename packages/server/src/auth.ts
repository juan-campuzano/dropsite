import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./app.js";
import { ApiError } from "./errors.js";
import type { Auth, Registry } from "./ports.js";
import { ACCOUNT_TOKEN_PATTERN, hashToken } from "./tokens.js";

/** Same error for a missing, malformed, unknown or revoked token. */
export function unauthenticated(): ApiError {
  return new ApiError("unauthenticated", "A valid access token is required.", {
    headers: { "WWW-Authenticate": "Bearer" },
  });
}

/**
 * Bearer authentication with account tokens (personal and CLI). The upload
 * endpoint is exempt (its token in the URL is the credential), and so is the
 * device flow under `/v1/auth/device`. CLI tokens stop
 * working after `cliIdleDays` without use.
 */
export function bearerAuth(
  registry: Registry,
  auth: Pick<Auth, "getUser">,
  clock: () => Date,
  opts: { cliIdleDays: number } = { cliIdleDays: 90 },
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.req.path.startsWith("/v1/uploads/")) return next();
    // The device flow's two endpoints take no Authorization header.
    if (
      c.req.path === "/v1/auth/device" ||
      c.req.path === "/v1/auth/device/token"
    )
      return next();
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header);
    const token = match?.[1];
    if (!token || !ACCOUNT_TOKEN_PATTERN.test(token)) throw unauthenticated();
    const tokenHash = hashToken(token);
    const record = await registry.findAccessToken(tokenHash, {
      now: clock(),
      cliIdleDays: opts.cliIdleDays,
    });
    const user = record ? await auth.getUser(record.userId) : null;
    if (!record || !user) throw unauthenticated();
    c.set("user", user);
    c.set("tokenId", tokenHash.slice(0, 32));
    c.set("token", { id: record.id, kind: record.kind });
    await next();
  };
}
