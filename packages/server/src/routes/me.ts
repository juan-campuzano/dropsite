import type { ApiApp } from "../app.js";

/** `GET /me`: the token's user (spec/milestone-1/authentication.md). */
export function meRoutes(api: ApiApp): void {
  api.get("/me", (c) => {
    const { id, name, email } = c.get("user");
    return c.json({ id, name, email }, 200);
  });
}
