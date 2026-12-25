import type { ApiApp } from "../app.js";
import type { Config } from "../config.js";
import type { User } from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";

/** Whether the user may claim sites (spec/milestone-2/accounts.md#publishers). */
export function canPublish(user: User, config: Config): boolean {
  return config.publishers === "all" || user.canPublish;
}

export function userJson(user: User, config: Config) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    emailVerified: user.emailVerified,
    canPublish: canPublish(user, config),
  };
}

/** `GET /me`: the token's user (spec/milestone-1/authentication.md, spec/milestone-2/accounts.md). */
export function meRoutes(
  api: ApiApp,
  rateLimits: RateLimiter,
  config: Config,
): void {
  api.get("/me", async (c) => {
    await rateLimits.request(c);
    return c.json(userJson(c.get("user"), config), 200);
  });
}
