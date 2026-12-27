import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./app.js";
import type { Config } from "./config.js";
import { ApiError } from "./errors.js";
import { isValidSiteName, siteOrigin } from "./names.js";

/** The operations site pages call: `/v1/sites/{site}/` + `collections`, `files`, `ai`, `realtime` or `channels`. */
const SITE_DATA_PATH =
  /^\/v1\/sites\/([^/]+)\/(?:collections|files|ai|realtime|channels)(?:\/|$)/;

/**
 * CORS for the data, files, AI and realtime operations (spec/milestone-2/site-sign-in.md#cors-on-the-api):
 * only the path's own site origin is allowed, never with credentials.
 * Preflights are answered here, before authentication. Every other `/v1`
 * operation sends no CORS headers.
 */
export function siteCors(config: Config): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const match = SITE_DATA_PATH.exec(c.req.path);
    if (!match) return next();
    const name = decodeURIComponent(match[1]!);
    const origin = c.req.header("origin");
    const allowed =
      origin !== undefined &&
      isValidSiteName(name) &&
      origin === siteOrigin(name, config.apiOrigin, config.appsDomain);
    c.header("Vary", "Origin");
    if (c.req.method === "OPTIONS") {
      if (!allowed) {
        throw new ApiError(
          "origin_not_allowed",
          "Only the site's own pages may call this operation from a browser.",
        );
      }
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE");
      c.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
      c.header("Access-Control-Max-Age", "600");
      return c.body(null, 204);
    }
    if (allowed) c.header("Access-Control-Allow-Origin", origin);
    await next();
  };
}
