import type { ApiApp } from "../app.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import { ApiError } from "../errors.js";
import type { Logger } from "../logger.js";
import { parseManifest } from "../manifest.js";
import type { KeyedMutex } from "../mutex.js";
import { siteUrl } from "../names.js";
import { DEPLOY_ID_PATTERN } from "../paths.js";
import type { DeployRecord, Registry, SiteStorage } from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import { InvalidCursorError } from "../registry-errors.js";
import { newId } from "../tokens.js";
import { ownedSite } from "./sites.js";

export interface DeploysDependencies {
  config: Config;
  registry: Registry;
  storage: SiteStorage;
  clock: () => Date;
  logger: Logger;
  siteMutex: KeyedMutex;
  rateLimits: RateLimiter;
}

const MAX_MISSING_LISTED = 100;

function deployNotFound(): ApiError {
  return new ApiError("deploy_not_found", "No such deploy for this site.");
}

const isExpired = (deploy: DeployRecord, now: Date) =>
  deploy.status === "pending" &&
  new Date(deploy.expiresAt).getTime() <= now.getTime();

/** The API form of a deploy. A pending deploy past its expiry reads as `expired`. */
export function deployJson(deploy: DeployRecord, now: Date) {
  const status = isExpired(deploy, now) ? "expired" : deploy.status;
  return {
    id: deploy.id,
    site: deploy.site,
    status,
    createdAt: deploy.createdAt,
    createdBy: deploy.createdBy,
    ...(status === "pending" ? { expiresAt: deploy.expiresAt } : {}),
    ...(deploy.finalizedAt !== null ? { finalizedAt: deploy.finalizedAt } : {}),
    fileCount: deploy.files.length,
    totalBytes: deploy.files.reduce((sum, f) => sum + f.size, 0),
  };
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return 20;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 100) {
    throw new ApiError(
      "invalid_request",
      "limit must be a whole number from 1 to 100.",
      {
        details: { field: "limit" },
      },
    );
  }
  return Number(raw);
}

/** The deploy protocol (spec/milestone-1/deploy-protocol.md). */
export function deployRoutes(api: ApiApp, deps: DeploysDependencies): void {
  const { config, registry, storage, clock, logger, siteMutex, rateLimits } =
    deps;

  api.post("/sites/:site/deploys", async (c) => {
    const user = c.get("user");
    const site = await ownedSite(registry, c.req.param("site"), user.id);
    await rateLimits.request(c);
    await rateLimits.deploy(c);
    const files = parseManifest(
      await readJsonBody(c, config.limits.maxRequestBodyBytes),
      config.limits,
    );

    const now = clock();
    const expiresAt = new Date(
      now.getTime() + config.limits.deployTtlSeconds * 1000,
    );
    const { created, live } = await siteMutex(site.name, async () => {
      const result = await registry.createDeploy({
        id: newId("dep", 12),
        site: site.name,
        createdBy: user.id,
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
        files,
      });
      if (!result) return { created: null, live: [] };
      for (const id of result.superseded) {
        await storage.discardStaging(site.name, id).catch((error: unknown) =>
          logger.error("discard_staging_failed", {
            site: site.name,
            deployId: id,
            message: String(error),
          }),
        );
      }
      return { created: result, live: await storage.listLiveFiles(site.name) };
    });
    if (!created) throw new ApiError("site_not_found", "No such site.");

    const have = new Set(live.map((f) => `${f.hash}:${f.size}`));
    const needed = new Map<string, number>();
    for (const f of files)
      if (!have.has(`${f.hash}:${f.size}`)) needed.set(f.hash, f.size);
    const uploads = [];
    for (const [hash, size] of needed) {
      const signed = await storage.signUpload(
        site.name,
        created.deploy.id,
        { hash, size },
        { expiresAt },
      );
      uploads.push({ hash, size, ...signed });
    }

    logger.info("deploy_created", {
      requestId: c.get("requestId"),
      site: site.name,
      deployId: created.deploy.id,
      files: files.length,
      uploads: uploads.length,
    });
    return c.json(
      {
        ...deployJson(created.deploy, now),
        expiresAt: created.deploy.expiresAt,
        uploads,
      },
      201,
    );
  });

  api.get("/sites/:site/deploys", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    await rateLimits.request(c);
    const limit = parseLimit(c.req.query("limit"));
    const cursor = c.req.query("cursor");
    if (cursor !== undefined && (cursor.length === 0 || cursor.length > 512)) {
      throw new ApiError("invalid_request", "cursor is not valid.", {
        details: { field: "cursor" },
      });
    }
    let page: Awaited<ReturnType<Registry["listDeploys"]>>;
    try {
      page = await registry.listDeploys(site.name, { limit, cursor });
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        throw new ApiError("invalid_request", "cursor is not valid.", {
          details: { field: "cursor" },
        });
      }
      throw error;
    }
    const now = clock();
    return c.json(
      {
        deploys: page.deploys.map((d) => deployJson(d, now)),
        ...(page.nextCursor !== undefined
          ? { nextCursor: page.nextCursor }
          : {}),
      },
      200,
    );
  });

  api.get("/sites/:site/deploys/:deployId", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    await rateLimits.request(c);
    const id = c.req.param("deployId");
    const deploy = DEPLOY_ID_PATTERN.test(id)
      ? await registry.getDeploy(site.name, id)
      : null;
    if (!deploy) throw deployNotFound();
    return c.json(deployJson(deploy, clock()), 200);
  });

  api.post("/sites/:site/deploys/:deployId/finalize", async (c) => {
    const site = await ownedSite(
      registry,
      c.req.param("site"),
      c.get("user").id,
    );
    await rateLimits.request(c);
    const id = c.req.param("deployId");
    if (!DEPLOY_ID_PATTERN.test(id)) throw deployNotFound();

    // One finalize, create or delete of a site at a time: the files switch
    // and the registry change happen together, in order.
    const finalized = await siteMutex(site.name, async () => {
      const deploy = await registry.getDeploy(site.name, id);
      if (!deploy) throw deployNotFound();
      if (deploy.status === "finalized") return deploy;

      const now = clock();
      if (deploy.status !== "pending" || isExpired(deploy, now)) {
        if (deploy.status === "pending") {
          await registry.finalizeDeploy(site.name, id, { now });
          await storage.discardStaging(site.name, id);
        }
        throw new ApiError(
          "deploy_not_pending",
          `This deploy is ${isExpired(deploy, now) ? "expired" : deploy.status}.`,
          {
            details: {
              status: isExpired(deploy, now) ? "expired" : deploy.status,
            },
          },
        );
      }

      const available = new Set<string>();
      for (const b of await storage.listStagedBlobs(site.name, id))
        available.add(`${b.hash}:${b.size}`);
      for (const f of await storage.listLiveFiles(site.name))
        available.add(`${f.hash}:${f.size}`);
      const missing = [
        ...new Set(
          deploy.files
            .filter((f) => !available.has(`${f.hash}:${f.size}`))
            .map((f) => f.hash),
        ),
      ];
      if (missing.length > 0) {
        throw new ApiError(
          "deploy_incomplete",
          `${missing.length} file${missing.length === 1 ? " has" : "s have"} not been uploaded yet.`,
          {
            details: {
              missing: missing.slice(0, MAX_MISSING_LISTED),
              missingCount: missing.length,
            },
          },
        );
      }

      await storage.activate(site.name, id, deploy.files);
      const result = await registry.finalizeDeploy(site.name, id, { now });
      if (!result) throw deployNotFound();
      if (result.status !== "finalized") {
        throw new ApiError(
          "deploy_not_pending",
          `This deploy is ${result.status}.`,
          {
            details: { status: result.status },
          },
        );
      }
      logger.info("deploy_finalized", {
        requestId: c.get("requestId"),
        site: site.name,
        deployId: id,
      });
      return result;
    });

    return c.json(
      {
        ...deployJson(finalized, clock()),
        url: siteUrl(site.name, config.apiOrigin, config.appsDomain),
      },
      200,
    );
  });
}
