import type { Context } from "hono";
import type { AppEnv } from "./app.js";
import type { Config } from "./config.js";
import { ApiError } from "./errors.js";
import type { Registry } from "./ports.js";

/**
 * Rate limits from spec/milestone-1/limits-and-errors.md, on fixed windows
 * kept in the registry. Routes call these after authentication and ownership
 * checks, so a request rejected for either does not count. Uploads count
 * toward no limit.
 */
export function createRateLimiter(
  registry: Registry,
  config: Config,
  clock: () => Date,
) {
  async function hit(
    key: string,
    max: number,
    windowSeconds: number,
    limit: string,
  ): Promise<void> {
    const now = clock();
    const count = await registry.hitRateLimit(key, { now, windowSeconds });
    if (count <= max) return;
    const nowSeconds = now.getTime() / 1000;
    const windowEnd =
      (Math.floor(nowSeconds / windowSeconds) + 1) * windowSeconds;
    const retryAfter = Math.max(1, Math.ceil(windowEnd - nowSeconds));
    throw new ApiError(
      "rate_limited",
      `Too many requests. Try again in ${retryAfter} seconds.`,
      {
        headers: { "Retry-After": String(retryAfter) },
        details: { limit, max, retryAfter },
      },
    );
  }

  const { limits } = config;
  return {
    /** Any API call: per access token, per minute. */
    request: (c: Context<AppEnv>) =>
      hit(
        `req:${c.get("tokenId")}`,
        limits.requestsPerMinute,
        60,
        "requestsPerMinute",
      ),
    /** `claimSite`: per user, per hour. */
    claim: (c: Context<AppEnv>) =>
      hit(
        `claim:${c.get("user").id}`,
        limits.claimsPerHour,
        3600,
        "claimsPerHour",
      ),
    /** `createDeploy`: per user, per hour. */
    deploy: (c: Context<AppEnv>) =>
      hit(
        `deploy:${c.get("user").id}`,
        limits.deploysPerHour,
        3600,
        "deploysPerHour",
      ),
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
