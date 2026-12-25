import type { ApiApp } from "../app.js";
import type { RateLimiter } from "../rate-limit.js";

/** `GET /me`: the token's user (spec/milestone-1/authentication.md). */
export function meRoutes(api: ApiApp, rateLimits: RateLimiter): void {
  api.get("/me", async (c) => {
    await rateLimits.request(c);
    const { id, name, email } = c.get("user");
    return c.json({ id, name, email }, 200);
  });
}
