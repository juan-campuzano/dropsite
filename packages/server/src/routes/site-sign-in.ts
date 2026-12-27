import { createHash } from "node:crypto";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { siteAccess } from "../access.js";
import type { ApiApp, AppEnv } from "../app.js";
import type { Config } from "../config.js";
import { ApiError } from "../errors.js";
import {
  isReservedName,
  isValidSiteName,
  siteLabelFromHost,
  siteOrigin,
} from "../names.js";
import { html, page, platform404Response } from "../pages.js";
import type {
  Auth,
  Database,
  Registry,
  SiteRecord,
  SiteStorage,
  User,
} from "../ports.js";
import { randomToken, s256, type SiteAuth } from "../site-auth.js";
import { hashToken } from "../tokens.js";
import { htmlResponse, redirect, safeNext } from "./platform.js";

export interface SiteSignInDependencies {
  config: Config;
  auth: Auth;
  registry: Registry;
  siteAuth: SiteAuth;
  clock: () => Date;
  /** For serving user files at `/_ds/files/` (spec/milestone-2/files.md#serving). */
  database?: Database;
  storage?: SiteStorage;
  /** The browser SDK served at `/_ds/sdk.js` (spec/milestone-2/sdk.md#loading). */
  sdkScript?: string;
}

/** Types served inline; everything else is an attachment (spec/milestone-2/files.md#serving). */
const INLINE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "video/mp4",
  "video/webm",
  "application/pdf",
  "text/plain",
]);

const FLOW_SECONDS = 600;
/** A site session older than this is re-issued by the server (spec/milestone-2/site-sign-in.md). */
const SESSION_REFRESH_SECONDS = 600;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const STATE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** The host the request was sent to, as the edge passed it on. */
function hostOf(c: Context<AppEnv>): string {
  return new URL(c.req.url).host;
}

const platform404 = platform404Response;

/** The methods of a platform route on a site origin, or null when the path is not one. */
export function dsRouteMethods(path: string): string | null {
  switch (path) {
    case "/_ds/login":
    case "/_ds/callback":
    case "/_ds/session":
    case "/_ds/sdk.js":
      return "GET, HEAD";
    case "/_ds/logout":
      return "POST";
  }
  return /^\/_ds\/files\/[^/]+\/[^/]+$/.test(path) ? "GET, HEAD" : null;
}

export function siteCookieNames(config: Config) {
  const secure = config.apiOrigin.startsWith("https:");
  return {
    secure,
    session: secure ? "__Host-ds_site" : "ds_site",
    flow: "ds_auth",
  };
}

/**
 * Site sign-in: `/_ds/login`, `/_ds/callback`, `/_ds/session` and
 * `/_ds/logout` on site origins, and `/authorize` on the API host
 * (spec/milestone-2/site-sign-in.md).
 */
export function siteSignInRoutes(
  app: ApiApp,
  deps: SiteSignInDependencies,
): void {
  const { config, auth, registry, siteAuth, clock } = deps;
  const apiHost = new URL(config.apiOrigin).host.toLowerCase();
  const cookies = siteCookieNames(config);
  const secureFlag = cookies.secure ? "; Secure" : "";
  const sessionMaxAge = config.limits.siteSessionDays * 24 * 60 * 60;

  const flowCookie = (value: string, maxAge: number) =>
    `${cookies.flow}=${value}; Path=/_ds/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureFlag}`;
  const clearFlowCookie = () => flowCookie("", 0);
  const sessionCookie = (value: string, maxAge: number) =>
    `${cookies.session}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureFlag}`;
  const clearSessionCookie = () => sessionCookie("", 0);

  const originOf = (name: string) =>
    siteOrigin(name, config.apiOrigin, config.appsDomain);
  const callbackOf = (name: string) => `${originOf(name)}/_ds/callback`;

  /** The site a request on a site origin is for, or null (platform 404). */
  async function requestSite(c: Context<AppEnv>): Promise<SiteRecord | null> {
    const label = siteLabelFromHost(hostOf(c), config.appsDomain);
    if (
      label === null ||
      !isValidSiteName(label) ||
      isReservedName(label, config.extraReservedNames)
    )
      return null;
    return registry.getSite(label);
  }

  // Requests for a site origin only reach `/_ds/` routes; the API host never
  // serves `/_ds/`.
  app.use("*", async (c, next) => {
    const host = hostOf(c).toLowerCase();
    const onSite =
      host !== apiHost && siteLabelFromHost(host, config.appsDomain) !== null;
    const dsPath = c.req.path === "/_ds" || c.req.path.startsWith("/_ds/");
    if (onSite && !dsPath) return platform404();
    if (!onSite && dsPath) throw new ApiError("not_found", "No such route.");
    await next();
  });

  function expiredLinkPage(name: string): Response {
    return htmlResponse(
      400,
      page(
        "Sign-in expired",
        html`<h1>This sign-in link has expired</h1>
          <p>Try again.</p>
          <p><a href="/_ds/login">Sign in to ${name}</a></p>`,
      ),
      [clearFlowCookie()],
    );
  }

  app.get("/_ds/login", async (c) => {
    const site = await requestSite(c);
    if (!site) return platform404();
    const returnTo = safeNext(c.req.query("return"));
    const state = randomToken(16);
    const verifier = randomToken(32);
    const sealed = siteAuth.sealFlow({
      site: site.name,
      state,
      verifier,
      return: returnTo,
      exp: seconds(clock()) + FLOW_SECONDS,
    });
    const query = new URLSearchParams({
      site: site.name,
      redirect_uri: callbackOf(site.name),
      state,
      code_challenge: s256(verifier),
      code_challenge_method: "S256",
    });
    return redirect(`${config.apiOrigin}/authorize?${query}`, [
      flowCookie(sealed, FLOW_SECONDS),
    ]);
  });

  app.get("/_ds/callback", async (c) => {
    const site = await requestSite(c);
    if (!site) return platform404();
    const now = clock();
    const flow = siteAuth.openFlow(getCookie(c, cookies.flow));
    const state = c.req.query("state");
    if (
      !flow ||
      flow.site !== site.name ||
      flow.exp <= seconds(now) ||
      typeof state !== "string" ||
      state !== flow.state
    )
      return expiredLinkPage(site.name);

    if (c.req.query("error") === "access_denied") {
      return htmlResponse(
        200,
        page(
          "Sign-in cancelled",
          html`<h1>Sign-in cancelled</h1>
            <p>Nothing was shared with ${site.name}.</p>
            <p><a href="/">Back to ${site.name}</a></p>`,
        ),
        [clearFlowCookie()],
      );
    }

    const code = c.req.query("code") ?? "";
    const record = CODE_PATTERN.test(code)
      ? await registry.consumeAuthorizationCode(hashToken(code), { now })
      : null;
    if (
      !record ||
      record.siteId !== site.id ||
      record.site !== site.name ||
      record.redirectUri !== callbackOf(site.name) ||
      record.codeChallenge !== s256(flow.verifier)
    )
      return expiredLinkPage(site.name);

    const session = siteAuth.signSession({
      site: site.name,
      sid: site.id,
      sub: record.userId,
      iat: seconds(now),
    });
    return redirect(safeNext(flow.return), [
      sessionCookie(session, sessionMaxAge),
      clearFlowCookie(),
    ]);
  });

  /** The user of a valid site session for `site` whose access holds now, or null. */
  async function sessionUser(
    site: SiteRecord,
    value: string | undefined,
  ): Promise<{ user: User; iat: number } | null> {
    const claims = siteAuth.verifySession(value);
    const now = seconds(clock());
    if (
      !claims ||
      claims.site !== site.name ||
      claims.sid !== site.id ||
      claims.iat > now + 60 ||
      now - claims.iat >= sessionMaxAge
    )
      return null;
    const user = await auth.getUser(claims.sub);
    if (!user || (await siteAccess(registry, site, user)) !== "allowed")
      return null;
    return { user, iat: claims.iat };
  }

  app.get("/_ds/session", async (c) => {
    const site = await requestSite(c);
    if (!site) return platform404();
    const raw = getCookie(c, cookies.session);
    const found = await sessionUser(site, raw);
    const body = {
      site: site.name,
      apiUrl: config.apiBaseUrl,
      visibility: site.visibility,
      user: null as null | {
        id: string;
        name: string;
        email: string;
        image: string | null;
      },
      token: null as string | null,
      expiresAt: null as string | null,
      limits: {
        maxDocumentBytes: config.limits.maxDocumentBytes,
        maxUploadBytes: config.limits.maxUploadBytes,
      },
    };
    if (!found) {
      if (raw !== undefined) c.header("Set-Cookie", clearSessionCookie());
      return c.json(body, 200);
    }
    const now = clock();
    const exp = seconds(now) + config.limits.siteTokenSeconds;
    body.user = {
      id: found.user.id,
      name: found.user.name,
      email: found.user.email,
      image: found.user.image ?? null,
    };
    body.token = siteAuth.signToken({
      site: site.name,
      sid: site.id,
      sub: found.user.id,
      exp,
    });
    body.expiresAt = new Date(exp * 1000).toISOString();
    if (seconds(now) - found.iat > SESSION_REFRESH_SECONDS) {
      const fresh = siteAuth.signSession({
        site: site.name,
        sid: site.id,
        sub: found.user.id,
        iat: seconds(now),
      });
      c.header("Set-Cookie", sessionCookie(fresh, sessionMaxAge));
    }
    return c.json(body, 200);
  });

  app.post("/_ds/logout", async (c) => {
    const site = await requestSite(c);
    if (!site) return platform404();
    if (c.req.header("origin") !== originOf(site.name)) {
      throw new ApiError(
        "forbidden_origin",
        "Signing out of a site only works from the site itself.",
      );
    }
    c.header("Set-Cookie", clearSessionCookie());
    return c.body(null, 204);
  });

  const sdkEtag = deps.sdkScript
    ? `"${createHash("sha256").update(deps.sdkScript).digest("hex").slice(0, 32)}"`
    : null;

  app.get("/_ds/sdk.js", async (c) => {
    const site = await requestSite(c);
    if (!site || deps.sdkScript === undefined || !sdkEtag) return platform404();
    const headers: Record<string, string> = {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      ETag: sdkEtag,
    };
    const match = c.req.header("if-none-match");
    if (match && match.split(",").some((tag) => tag.trim() === sdkEtag))
      return new Response(null, { status: 304, headers });
    return new Response(deps.sdkScript, { status: 200, headers });
  });

  app.get("/_ds/files/:fileId/:name", async (c) => {
    const site = await requestSite(c);
    const { database, storage } = deps;
    if (!site || !database || !storage) return platform404();
    let viewer: User | null = null;
    if (site.visibility !== "public") {
      const found = await sessionUser(site, getCookie(c, cookies.session));
      if (!found) {
        const url = new URL(c.req.url);
        const location = `/_ds/login?return=${encodeURIComponent(url.pathname + url.search)}`;
        return redirect(location);
      }
      viewer = found.user;
    }
    const file = await database.getFile(
      {
        siteId: site.id,
        userId: viewer?.id ?? null,
        isSiteOwner: viewer?.id === site.ownerId,
      },
      c.req.param("fileId"),
    );
    if (!file || file.status !== "ready" || c.req.param("name") !== file.name)
      return platform404();
    const etag = `"${file.sha256}"`;
    const headers: Record<string, string> = {
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control":
        site.visibility === "public"
          ? "public, max-age=300"
          : "private, max-age=300",
      ETag: etag,
    };
    const baseType = file.contentType.split(";")[0]!.trim();
    if (INLINE_TYPES.has(baseType)) {
      headers["Content-Type"] =
        baseType === "text/plain" ? "text/plain; charset=utf-8" : baseType;
      headers["Content-Disposition"] = "inline";
    } else {
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Disposition"] =
        `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`;
    }
    const match = c.req.header("if-none-match");
    if (match && match.split(",").some((tag) => tag.trim() === etag))
      return new Response(null, { status: 304, headers });
    const body = await storage.readFile(site.name, file.id);
    if (!body) return platform404();
    headers["Content-Length"] = String(file.size);
    return new Response(body, { status: 200, headers });
  });

  app.all("/_ds/*", async (c) => {
    // A listed route with another method: 405 with its Allow header
    // (spec/milestone-2/edge.md#platform-routes-changes-32). Anything else
    // under /_ds/ is the platform 404.
    const allow = dsRouteMethods(c.req.path);
    if (allow) {
      throw new ApiError(
        "method_not_allowed",
        `${c.req.method} is not allowed here. Allowed: ${allow}.`,
        { headers: { Allow: allow } },
      );
    }
    return platform404();
  });

  // ---- /authorize on the API host ----------------------------------------

  interface AuthorizeRequest {
    name: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
  }

  function readAuthorize(
    params: Record<string, string | undefined>,
  ): AuthorizeRequest | null {
    const name = params.site ?? "";
    if (!isValidSiteName(name)) return null;
    if (params.redirect_uri !== callbackOf(name)) return null;
    if (params.code_challenge_method !== "S256") return null;
    const codeChallenge = params.code_challenge ?? "";
    const state = params.state ?? "";
    if (!CHALLENGE_PATTERN.test(codeChallenge) || !STATE_PATTERN.test(state))
      return null;
    return { name, redirectUri: params.redirect_uri, state, codeChallenge };
  }

  function invalidRequestPage(): Response {
    return htmlResponse(
      400,
      page(
        "Sign-in error",
        html`<h1>This sign-in request is not valid</h1>
          <p>
            Go back to the site and sign in again. If it keeps happening, the
            link you followed may not come from a dropsite site.
          </p>`,
      ),
    );
  }

  function noAccessPage(user: User, request: AuthorizeRequest): Response {
    const back = `/authorize?${authorizeQuery(request)}`;
    return htmlResponse(
      403,
      page(
        "No access",
        html`<h1>You don't have access to ${request.name}</h1>
          <p>You are signed in as ${user.email}.</p>
          ${
            user.emailVerified
              ? ""
              : html`<p class="note">
                  Your email is not verified yet. If you were invited, open the
                  verification link that was sent to ${user.email}, or ask the
                  operator of this instance to verify it, then try again.
                </p>`
          }
          <form method="post" action="/logout">
            <input type="hidden" name="next" value="${back}" />
            <button class="secondary" type="submit">
              Sign out and use another account
            </button>
          </form>`,
      ),
    );
  }

  function authorizeQuery(request: AuthorizeRequest): string {
    return new URLSearchParams({
      site: request.name,
      redirect_uri: request.redirectUri,
      state: request.state,
      code_challenge: request.codeChallenge,
      code_challenge_method: "S256",
    }).toString();
  }

  function consentPage(request: AuthorizeRequest, user: User): Response {
    const hidden = html`<input
        type="hidden"
        name="site"
        value="${request.name}"
      />
      <input type="hidden" name="redirect_uri" value="${request.redirectUri}" />
      <input type="hidden" name="state" value="${request.state}" />
      <input
        type="hidden"
        name="code_challenge"
        value="${request.codeChallenge}"
      />
      <input type="hidden" name="code_challenge_method" value="S256" />`;
    return htmlResponse(
      200,
      page(
        `Allow ${request.name}?`,
        html`<h1>Sign in to ${request.name}</h1>
          <p>
            <strong>${request.name}</strong> wants to know your name, email and
            picture, and to save data and files as you on this
            site${config.ai ? ", and to use this instance's AI as you" : ""}.
          </p>
          <p class="note">Signed in as ${user.email}.</p>
          <form method="post" action="/authorize">
            ${hidden}
            <input type="hidden" name="decision" value="allow" />
            <button type="submit">Allow</button>
          </form>
          <form method="post" action="/authorize">
            ${hidden}
            <input type="hidden" name="decision" value="cancel" />
            <button class="secondary" type="submit">Cancel</button>
          </form>`,
      ),
    );
  }

  async function issueCode(
    request: AuthorizeRequest,
    site: SiteRecord,
    user: User,
  ): Promise<Response> {
    const code = randomToken(32);
    const now = clock();
    await registry.createAuthorizationCode({
      codeHash: hashToken(code),
      userId: user.id,
      siteId: site.id,
      site: site.name,
      codeChallenge: request.codeChallenge,
      redirectUri: request.redirectUri,
      expiresAt: new Date(
        now.getTime() + config.limits.authorizationCodeSeconds * 1000,
      ).toISOString(),
    });
    const query = new URLSearchParams({ code, state: request.state });
    return redirect(`${request.redirectUri}?${query}`);
  }

  app.get("/authorize", async (c) => {
    const user = await auth.getSessionUser(c.req.raw);
    if (!user) {
      const here = `/authorize?${new URL(c.req.url).searchParams}`;
      return redirect(`/login?next=${encodeURIComponent(here)}`);
    }
    const request = readAuthorize(c.req.query());
    if (!request) return invalidRequestPage();
    const site = isReservedName(request.name, config.extraReservedNames)
      ? null
      : await registry.getSite(request.name);
    const access = await siteAccess(registry, site, user);
    if (access === "denied" || !site) return noAccessPage(user, request);
    if (access === "needs_consent") return consentPage(request, user);
    return issueCode(request, site, user);
  });

  app.post("/authorize", async (c) => {
    if (c.req.header("origin") !== config.apiOrigin) {
      return htmlResponse(
        403,
        page(
          "Not allowed",
          html`<h1>Not allowed</h1>
            <p>This form can only be sent from ${config.apiOrigin}.</p>`,
        ),
      );
    }
    const user = await auth.getSessionUser(c.req.raw);
    if (!user) return redirect("/login");
    const body = await c.req.parseBody().catch(() => ({}));
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(body))
      if (typeof value === "string") fields[key] = value;
    const request = readAuthorize(fields);
    if (!request) return invalidRequestPage();
    if (fields.decision !== "allow") {
      const query = new URLSearchParams({
        error: "access_denied",
        state: request.state,
      });
      return redirect(`${request.redirectUri}?${query}`);
    }
    const site = isReservedName(request.name, config.extraReservedNames)
      ? null
      : await registry.getSite(request.name);
    const access = await siteAccess(registry, site, user);
    if (access === "denied" || !site) return noAccessPage(user, request);
    if (access === "needs_consent")
      await registry.grantConsent(user.id, site.id, { now: clock() });
    return issueCode(request, site, user);
  });
}
