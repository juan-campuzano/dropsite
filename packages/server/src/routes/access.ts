import type { ApiApp } from "../app.js";
import { isValidInviteEmail, normalizeEmail } from "../access.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import { ApiError } from "../errors.js";
import { isValidSiteName } from "../names.js";
import type { Registry } from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import type { Publisher } from "../realtime.js";
import { ownedSite } from "./sites.js";

export interface AccessDependencies {
  publisher: Publisher;
  config: Config;
  registry: Registry;
  clock: () => Date;
  rateLimits: RateLimiter;
}

function invalidEmail(email: string): ApiError {
  return new ApiError("invalid_email", "That is not a valid email address.", {
    details: { email: email.slice(0, 254) },
  });
}

/**
 * Invites (`/sites/{site}/invites`) and consents (`/consents`)
 * (spec/milestone-2/visibility-and-access.md).
 */
export function accessRoutes(api: ApiApp, deps: AccessDependencies): void {
  const { config, registry, clock, rateLimits, publisher } = deps;

  api.get("/sites/:site/invites", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    await rateLimits.request(c);
    const invites = await registry.listInvites(site.id);
    return c.json({ invites }, 200);
  });

  api.post("/sites/:site/invites", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    await rateLimits.request(c);
    const body = await readJsonBody(c, config.limits.maxRequestBodyBytes);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ApiError(
        "invalid_request",
        "The request body must be a JSON object.",
      );
    }
    const raw = (body as Record<string, unknown>).email;
    if (typeof raw !== "string") {
      throw new ApiError(
        "invalid_request",
        "email is required and must be a string.",
        { details: { field: "email" } },
      );
    }
    const email = normalizeEmail(raw);
    if (!isValidInviteEmail(email)) throw invalidEmail(email);
    const max = config.limits.maxInvitesPerSite;
    const result = await registry.addInvite(site.id, email, {
      now: clock(),
      max,
    });
    switch (result.kind) {
      case "created":
        return c.json(result.invite, 201);
      case "existing":
        return c.json(result.invite, 200);
      case "limit_reached":
        throw new ApiError(
          "invite_limit_reached",
          `This site already has ${max} invites, the maximum.`,
          { details: { limit: "maxInvitesPerSite", max } },
        );
    }
  });

  api.delete("/sites/:site/invites/:email", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    await rateLimits.request(c);
    const email = normalizeEmail(c.req.param("email"));
    if (!(await registry.removeInvite(site.id, email))) {
      throw new ApiError("invite_not_found", "That email is not invited.", {
        details: { email: email.slice(0, 254) },
      });
    }
    await publisher.revoke(site.id);
    return c.body(null, 204);
  });

  api.get("/consents", async (c) => {
    await rateLimits.request(c);
    const consents = await registry.listConsents(c.get("user").id);
    return c.json(
      {
        consents: consents.map(({ site, createdAt }) => ({ site, createdAt })),
      },
      200,
    );
  });

  api.delete("/consents/:site", async (c) => {
    await rateLimits.request(c);
    const name = c.req.param("site");
    const site = isValidSiteName(name) ? await registry.getSite(name) : null;
    const revoked =
      site !== null &&
      (await registry.revokeConsent(c.get("user").id, site.id));
    if (!revoked) {
      throw new ApiError(
        "consent_not_found",
        "You have not consented to that site.",
      );
    }
    await publisher.revoke(site.id);
    return c.body(null, 204);
  });
}
