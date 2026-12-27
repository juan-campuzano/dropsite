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
const SIGN_IN_MAX = 10;
const SIGN_IN_WINDOW = 900;

export function createRateLimiter(
  registry: Registry,
  config: Config,
  clock: () => Date,
) {
  function limited(max: number, windowSeconds: number, limit: string) {
    const nowSeconds = clock().getTime() / 1000;
    const windowEnd =
      (Math.floor(nowSeconds / windowSeconds) + 1) * windowSeconds;
    const retryAfter = Math.max(1, Math.ceil(windowEnd - nowSeconds));
    return new ApiError(
      "rate_limited",
      `Too many requests. Try again in ${retryAfter} seconds.`,
      {
        headers: { "Retry-After": String(retryAfter) },
        details: { limit, max, retryAfter },
      },
    );
  }

  async function hit(
    key: string,
    max: number,
    windowSeconds: number,
    limit: string,
  ): Promise<void> {
    const count = await registry.hitRateLimit(key, {
      now: clock(),
      windowSeconds,
    });
    if (count > max) throw limited(max, windowSeconds, limit);
  }

  const signInKeys = (email: string, ip: string) => [
    `signin:email:${email.trim().toLowerCase()}`,
    `signin:ip:${ip}`,
  ];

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
    /**
     * Failed sign-ins: per email and per client IP, 10 per 15 minutes
     * (spec/milestone-2/accounts.md#sign-in-errors). `checkSignIn` throws
     * `rate_limited` once either key has 10 failures in the window;
     * `signInFailed` records one. Successful sign-ins count toward nothing.
     */
    checkSignIn: async (email: string, ip: string) => {
      for (const key of signInKeys(email, ip)) {
        const count = await registry.peekRateLimit(key, {
          now: clock(),
          windowSeconds: SIGN_IN_WINDOW,
        });
        if (count >= SIGN_IN_MAX)
          throw limited(SIGN_IN_MAX, SIGN_IN_WINDOW, "signInAttempts");
      }
    },
    signInFailed: async (email: string, ip: string) => {
      for (const key of signInKeys(email, ip))
        await registry.hitRateLimit(key, {
          now: clock(),
          windowSeconds: SIGN_IN_WINDOW,
        });
    },
    /** `POST /auth/device`: per client IP, per hour (spec/milestone-2/tokens-and-cli-login.md). */
    deviceStart: (ip: string) =>
      hit(
        `device:ip:${ip}`,
        limits.deviceStartsPerHour,
        3600,
        "deviceStartsPerHour",
      ),
    /**
     * Wrong user codes on the approval page: per user, 5 per minute. Throws
     * `rate_limited` on the sixth.
     */
    deviceWrongCode: (userId: string) =>
      hit(`device:wrong:${userId}`, 5, 60, "deviceCodeAttempts"),
    /**
     * Document and file writes: per user, per site, per minute
     * (spec/milestone-2/data.md#who-may-do-what).
     */
    write: (userId: string, siteId: string) =>
      hit(
        `write:${userId}:${siteId}`,
        limits.writesPerMinute,
        60,
        "writesPerMinute",
      ),
    /** AI calls: per user, per site, per minute (spec/milestone-4/limits-and-errors.md). */
    ai: (userId: string, siteId: string) =>
      hit(
        `ai:${userId}:${siteId}`,
        limits.aiCallsPerMinute,
        60,
        "aiCallsPerMinute",
      ),
    /** `POST /auth/app/token`: per client IP, per minute. */
    appToken: (ip: string) => hit(`app:ip:${ip}`, 10, 60, "appTokenPerMinute"),
    /** Channel messages: per user, per site, per minute. */
    publish: (userId: string, siteId: string) =>
      hit(
        `publish:${userId}:${siteId}`,
        limits.publishesPerMinute,
        60,
        "publishesPerMinute",
      ),
    /** Reads without a token on public sites: per client IP, per minute. */
    anonymousRead: (ip: string) =>
      hit(
        `anon:${ip}`,
        limits.anonymousReadsPerMinute,
        60,
        "anonymousReadsPerMinute",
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
