import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { siteAccess } from "./access.js";
import type { Config } from "./config.js";
import { silentLogger, type Logger } from "./logger.js";
import { isReservedName, isValidSiteName, siteLabelFromHost } from "./names.js";
import { escapeHtml, platform404Response } from "./pages.js";
import type { Auth, Registry } from "./ports.js";
import { siteCookieNames } from "./routes/site-sign-in.js";
import { createSiteAuth } from "./site-auth.js";

export interface EdgeCheckDependencies {
  config: Config;
  registry: Registry;
  auth: Pick<Auth, "getUser">;
  clock?: () => Date;
  logger?: Logger;
}

const HTML = "text/html; charset=utf-8";

/**
 * The edge-check endpoint for the Docker edge (spec/milestone-2/edge.md#docker-edge).
 * Caddy calls `GET /edge-check` with `forward_auth` before serving a site
 * without the `public` marker, passing the visitor's `Host` (as
 * `X-Forwarded-Host`), URI (`X-Forwarded-Uri`) and cookies:
 *
 * - `200`, empty: serve the request.
 * - `302` to `/_ds/login?return=...`: no site session the edge accepts.
 * - `404`: the platform 404 (unclaimed, reserved or invalid name).
 * - `503`: the check could not run (for example, the database is down).
 *
 * It listens on DROPSITE_INTERNAL_PORT, never on the public API port.
 */
export function createEdgeCheckApp(deps: EdgeCheckDependencies): Hono {
  const { config, registry, auth } = deps;
  const clock = deps.clock ?? (() => new Date());
  const logger = deps.logger ?? silentLogger;
  const siteAuth = createSiteAuth(config);
  const cookies = siteCookieNames(config);
  const app = new Hono();

  const page = (status: number, title: string, body: string) =>
    new Response(
      `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>\n<body>${body}</body>\n</html>\n`,
      {
        status,
        headers: { "Content-Type": HTML, "Cache-Control": "no-store" },
      },
    );

  app.get("/edge-check", async (c) => {
    try {
      const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
      const label = siteLabelFromHost(host, config.appsDomain);
      const site =
        label !== null &&
        isValidSiteName(label) &&
        !isReservedName(label, config.extraReservedNames)
          ? await registry.getSite(label)
          : null;
      if (!site) return platform404Response();
      if (site.visibility === "public") return c.body(null, 200);

      const claims = siteAuth.verifySession(getCookie(c, cookies.session));
      const now = Math.floor(clock().getTime() / 1000);
      if (
        claims &&
        claims.site === site.name &&
        claims.sid === site.id &&
        claims.iat <= now + 60 &&
        now - claims.iat < config.limits.edgeSessionSeconds
      ) {
        const user = await auth.getUser(claims.sub);
        if (user && (await siteAccess(registry, site, user)) === "allowed")
          return c.body(null, 200);
      }

      const uri = c.req.header("x-forwarded-uri") ?? "/";
      const returnTo = uri.startsWith("/") ? uri : "/";
      const location = `/_ds/login?return=${encodeURIComponent(returnTo)}`;
      const res = page(
        302,
        "Sign in",
        `<p><a href="${escapeHtml(location)}">Sign in to ${escapeHtml(site.name)}</a></p>`,
      );
      res.headers.set("Location", location);
      return res;
    } catch (error) {
      logger.error("edge_check_failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return page(
        503,
        "Unavailable",
        "<h1>Temporarily unavailable</h1><p>This site cannot be opened right now. Try again in a moment.</p>",
      );
    }
  });

  app.notFound(() => new Response(null, { status: 404 }));
  return app;
}
