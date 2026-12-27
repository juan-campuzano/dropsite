import type { ApiApp } from "../app.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import { ApiError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { RateLimiter } from "../rate-limit.js";
import type { Publisher } from "../realtime.js";
import { isReservedName, isValidSiteName, siteUrl } from "../names.js";
import type {
  Database,
  Registry,
  SiteRecord,
  SiteStorage,
  Visibility,
  SiteLock,
} from "../ports.js";
import { canPublish } from "./me.js";

export interface SitesDependencies {
  publisher: Publisher;
  config: Config;
  registry: Registry;
  database: Database;
  storage: SiteStorage;
  clock: () => Date;
  logger: Logger;
  siteLock: SiteLock;
  rateLimits: RateLimiter;
}

const VISIBILITIES = new Set(["private", "signed-in", "public"]);
const DAY_MS = 24 * 60 * 60 * 1000;

export function siteNotFound(): ApiError {
  return new ApiError("site_not_found", "No such site.");
}

export function siteJson(site: SiteRecord, config: Config) {
  return {
    name: site.name,
    url: siteUrl(site.name, config.apiOrigin, config.appsDomain),
    visibility: site.visibility,
    ai: site.ai,
    ownerId: site.ownerId,
    createdAt: site.createdAt,
    liveDeployId: site.liveDeployId,
    lastDeployedAt: site.lastDeployedAt,
  };
}

/**
 * The caller's site, or `404 site_not_found`: a site owned by someone else
 * and an invalid name look exactly like a missing site.
 */
export async function ownedSite(
  registry: Registry,
  name: string,
  userId: string,
): Promise<SiteRecord> {
  if (!isValidSiteName(name)) throw siteNotFound();
  const site = await registry.getSite(name);
  if (!site || site.ownerId !== userId) throw siteNotFound();
  return site;
}

function parseClaim(body: unknown): {
  name: string;
  visibility: string | undefined;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(
      "invalid_request",
      "The request body must be a JSON object.",
    );
  }
  const { name, visibility } = body as Record<string, unknown>;
  if (typeof name !== "string") {
    throw new ApiError(
      "invalid_request",
      "name is required and must be a string.",
      {
        details: { field: "name" },
      },
    );
  }
  if (
    visibility !== undefined &&
    (typeof visibility !== "string" || !VISIBILITIES.has(visibility))
  ) {
    throw new ApiError(
      "invalid_request",
      "visibility must be one of private, signed-in or public.",
      {
        details: { field: "visibility" },
      },
    );
  }
  return { name, visibility };
}

function parseSiteUpdate(body: unknown): {
  visibility?: Visibility;
  ai?: boolean;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(
      "invalid_request",
      "The request body must be a JSON object.",
    );
  }
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter(
    (key) => key !== "visibility" && key !== "ai",
  );
  if (extra.length > 0) {
    throw new ApiError(
      "invalid_request",
      `Only visibility and ai can be changed, not ${extra[0]}.`,
      { details: { field: extra[0] } },
    );
  }
  const { visibility, ai } = record;
  if (
    (visibility !== undefined || ai === undefined) &&
    (typeof visibility !== "string" || !VISIBILITIES.has(visibility))
  ) {
    throw new ApiError(
      "invalid_request",
      "visibility must be one of private, signed-in or public.",
      { details: { field: "visibility" } },
    );
  }
  if (ai !== undefined && typeof ai !== "boolean") {
    throw new ApiError("invalid_request", "ai must be true or false.", {
      details: { field: "ai" },
    });
  }
  return { visibility: visibility as Visibility | undefined, ai };
}

/** `/sites` and `/sites/{site}` (spec/milestone-1/naming-and-ownership.md, spec/milestone-2/visibility-and-access.md). */
export function siteRoutes(api: ApiApp, deps: SitesDependencies): void {
  const {
    config,
    registry,
    database,
    storage,
    clock,
    logger,
    siteLock,
    rateLimits,
  } = deps;

  /**
   * Runs `fn` under the site's lock, only if the name still is the incarnation
   * `id`: nothing is written for a site deleted or claimed again while the
   * request waited.
   */
  const whileCurrent = <T>(
    name: string,
    id: string,
    fn: (current: SiteRecord) => Promise<T>,
  ): Promise<T | null> =>
    siteLock(name, async () => {
      const current = await registry.getSite(name);
      return current?.id === id ? fn(current) : null;
    });

  /**
   * Gives the edge the registry's visibility. Also done when nothing changes,
   * so a retry repairs an edge write that failed.
   */
  const writeEdge = (name: string, id: string) =>
    whileCurrent(name, id, (current) =>
      storage.setVisibility(name, current.visibility, current.id),
    );

  api.get("/sites", async (c) => {
    await rateLimits.request(c);
    const sites = await registry.listSitesByOwner(c.get("user").id);
    return c.json({ sites: sites.map((s) => siteJson(s, config)) }, 200);
  });

  api.post("/sites", async (c) => {
    const user = c.get("user");
    await rateLimits.request(c);
    if (!canPublish(user, config)) {
      throw new ApiError(
        "publishing_not_allowed",
        "Your account may not claim sites. Ask the operator of this instance to allow you to publish.",
      );
    }
    await rateLimits.claim(c);
    const { name, visibility } = parseClaim(
      await readJsonBody(c, config.limits.maxRequestBodyBytes),
    );

    if (!isValidSiteName(name)) {
      throw new ApiError(
        "invalid_site_name",
        "Site names are 3 to 63 characters: lowercase letters, digits and single hyphens, not at the start or end.",
        { details: { name } },
      );
    }
    if (isReservedName(name, config.extraReservedNames)) {
      throw new ApiError(
        "site_name_reserved",
        `"${name}" is reserved and cannot be claimed.`,
        {
          details: { name },
        },
      );
    }

    const result = await registry.claimSite(name, user.id, {
      now: clock(),
      maxSites: config.limits.maxSitesPerUser,
      // New sites are private unless the claim says otherwise. Claiming a name
      // one already owns returns the site unchanged (spec/milestone-2/visibility-and-access.md).
      visibility: (visibility ?? "private") as SiteRecord["visibility"],
    });
    switch (result.kind) {
      case "created":
        await writeEdge(name, result.site.id);
        return c.json(siteJson(result.site, config), 201);
      case "existing":
        await writeEdge(name, result.site.id);
        return c.json(siteJson(result.site, config), 200);
      case "taken":
        throw new ApiError("site_name_taken", `"${name}" is already taken.`, {
          details: { name },
        });
      case "cooldown":
        throw new ApiError(
          "site_name_unavailable",
          `"${name}" was deleted recently and cannot be claimed yet.`,
          { details: { name } },
        );
      case "limit_reached":
        throw new ApiError(
          "site_limit_reached",
          `You already own ${config.limits.maxSitesPerUser} sites, the maximum.`,
          {
            details: {
              limit: "maxSitesPerUser",
              max: config.limits.maxSitesPerUser,
            },
          },
        );
    }
  });

  api.get("/sites/:site", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    return c.json(siteJson(site, config), 200);
  });

  /** Changes the visibility of a site, and the edge's copy of it. */
  async function changeVisibility(
    site: SiteRecord,
    visibility: Visibility,
  ): Promise<SiteRecord> {
    if (visibility === site.visibility) {
      await writeEdge(site.name, site.id);
      return site;
    }
    // Opening up: the registry first, then the edge. Restricting: the edge
    // first. Either way the edge never serves the site more openly than the
    // registry allows.
    const updated = await whileCurrent(site.name, site.id, async () => {
      if (visibility === "public") {
        const record = await registry.setSiteVisibility(site.name, visibility);
        if (record) await storage.setVisibility(site.name, visibility, site.id);
        return record;
      }
      await storage.setVisibility(site.name, visibility, site.id);
      return registry.setSiteVisibility(site.name, visibility);
    });
    if (!updated) throw siteNotFound();
    return updated;
  }

  api.patch("/sites/:site", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    await rateLimits.request(c);
    const change = parseSiteUpdate(
      await readJsonBody(c, config.limits.maxRequestBodyBytes),
    );
    let updated = site;
    if (change.visibility !== undefined) {
      updated = await changeVisibility(site, change.visibility);
      // Anything but opening to the public may take someone's access away.
      // Asked again after a failure, this still ends the old subscriptions.
      if (change.visibility !== "public") await deps.publisher.revoke(site.id);
      if (change.visibility !== site.visibility) {
        logger.info("site_visibility_changed", {
          site: site.name,
          visibility: change.visibility,
          requestId: c.get("requestId"),
        });
      }
    }
    if (change.ai !== undefined && change.ai !== updated.ai) {
      const record = await whileCurrent(site.name, site.id, () =>
        registry.setSiteAi(site.name, change.ai!),
      );
      if (!record) throw siteNotFound();
      updated = record;
      logger.info("site_ai_changed", {
        site: site.name,
        ai: change.ai,
        requestId: c.get("requestId"),
      });
    }
    return c.json(siteJson(updated, config), 200);
  });

  api.delete("/sites/:site", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    const now = clock();
    const cooldownUntil = new Date(
      now.getTime() + config.limits.nameCooldownDays * DAY_MS,
    );
    // The registry first: once the site is gone there, no finalize can make a
    // new version live. Then the files stop being served, before the 204.
    // The lock keeps a finalize of this site from running in between.
    const deleted = await whileCurrent(site.name, site.id, async () => {
      if (!(await registry.deleteSite(site.name, { now, cooldownUntil })))
        return false;
      await storage.removeSite(site.name);
      // The incarnation id already keeps the data out of a new claim; this
      // removes it (spec/milestone-2/data.md#site-deletion).
      await database.deleteSiteData(site.id);
      return true;
    });
    if (!deleted) throw siteNotFound();
    logger.info("site_deleted", {
      site: site.name,
      requestId: c.get("requestId"),
    });
    return c.body(null, 204);
  });
}
