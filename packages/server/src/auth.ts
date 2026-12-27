import type { MiddlewareHandler } from "hono";
import { siteAccess } from "./access.js";
import type { AppEnv } from "./app.js";
import { ApiError } from "./errors.js";
import type { Auth, Registry } from "./ports.js";
import { SITE_TOKEN_PREFIX, type SiteAuth } from "./site-auth.js";
import { ACCOUNT_TOKEN_PATTERN, hashToken } from "./tokens.js";

/**
 * Operations a site token may call (spec/milestone-2/tokens-and-cli-login.md
 * and spec/milestone-4/): `GET /me`, and the data, files, AI and realtime
 * operations of the token's own site. Returns the path's site name for one of
 * those, `""` for `/me`, or null when site tokens are not allowed.
 */
export function siteTokenTarget(method: string, path: string): string | null {
  if (path === "/v1/me" || path === "/v1/me/")
    return method === "GET" || method === "HEAD" ? "" : null;
  const match =
    /^\/v1\/sites\/([^/]+)\/(collections|files|ai|realtime|channels)(?:\/|$)/.exec(
      path,
    );
  return match ? decodeURIComponent(match[1]!) : null;
}

function tokenNotAllowed(): ApiError {
  return new ApiError(
    "token_not_allowed",
    "A site token can only call GET /me and the data, files, AI and realtime operations of its own site.",
  );
}

/** Same error for a missing, malformed, unknown or revoked token. */
export function unauthenticated(): ApiError {
  return new ApiError("unauthenticated", "A valid access token is required.", {
    headers: { "WWW-Authenticate": "Bearer" },
  });
}

/**
 * Bearer authentication with account tokens (personal and CLI). The upload
 * endpoint is exempt (its token in the URL is the credential), and so is the
 * device flow under `/v1/auth/device`. CLI tokens stop
 * working after `cliIdleDays` without use.
 */
export function bearerAuth(
  registry: Registry,
  auth: Pick<Auth, "getUser">,
  clock: () => Date,
  opts: { cliIdleDays: number; siteAuth?: SiteAuth } = { cliIdleDays: 90 },
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.req.path.startsWith("/v1/uploads/")) return next();
    // The device flow and the app's code exchange take no Authorization header.
    if (
      c.req.path === "/v1/auth/app/token" ||
      c.req.path === "/v1/auth/device" ||
      c.req.path === "/v1/auth/device/token"
    )
      return next();
    const header = c.req.header("authorization") ?? "";
    const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header);
    const token = match?.[1];
    // Reads of a site's data and files may come without a token: the route
    // allows them on public sites and answers 401 otherwise.
    if (
      header === "" &&
      (c.req.method === "GET" || c.req.method === "HEAD") &&
      (siteTokenTarget(c.req.method, c.req.path) ?? "") !== ""
    )
      return next();
    if (token?.startsWith(SITE_TOKEN_PREFIX) && opts.siteAuth) {
      await authenticateSiteToken(token, opts.siteAuth);
      return next();
    }
    if (!token || !ACCOUNT_TOKEN_PATTERN.test(token)) throw unauthenticated();
    const tokenHash = hashToken(token);
    const record = await registry.findAccessToken(tokenHash, {
      now: clock(),
      cliIdleDays: opts.cliIdleDays,
    });
    const user = record ? await auth.getUser(record.userId) : null;
    if (!record || !user) throw unauthenticated();
    c.set("user", user);
    c.set("tokenId", tokenHash.slice(0, 32));
    c.set("token", { id: record.id, kind: record.kind });
    await next();

    /**
     * Site tokens: signature and expiry, then the operation, then the site
     * and its incarnation, then the access check, which runs on every request
     * (spec/milestone-2/site-sign-in.md#site-tokens).
     */
    async function authenticateSiteToken(
      value: string,
      siteAuth: SiteAuth,
    ): Promise<void> {
      const claims = siteAuth.verifyToken(value);
      const now = clock();
      if (!claims || claims.exp <= Math.floor(now.getTime() / 1000))
        throw unauthenticated();
      const target = siteTokenTarget(c.req.method, c.req.path);
      if (target === null) throw tokenNotAllowed();
      if (target !== "" && target !== claims.site)
        throw new ApiError("site_not_found", "No such site.");
      const site = await registry.getSite(claims.site);
      if (!site || site.id !== claims.sid) throw unauthenticated();
      const user = await auth.getUser(claims.sub);
      if (!user) throw unauthenticated();
      if ((await siteAccess(registry, site, user)) !== "allowed") {
        throw new ApiError(
          "site_access_denied",
          "You no longer have access to this site. Sign in to it again.",
        );
      }
      c.set("user", user);
      c.set(
        "tokenId",
        hashToken(`site:${claims.sub}:${claims.site}`).slice(0, 32),
      );
      c.set("token", {
        id: null,
        kind: "site",
        site: site.name,
        siteId: site.id,
      });
    }
  };
}
