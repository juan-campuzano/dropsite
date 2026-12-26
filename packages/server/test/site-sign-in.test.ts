import { beforeEach, describe, expect, test } from "vitest";
import { createSiteAuth } from "../src/site-auth.js";
import { hashToken } from "../src/tokens.js";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

const API = "http://api.localhost:8080";
const SITE = "http://my-site.apps.localhost:8080";
const OTHER = "http://other-site.apps.localhost:8080";

interface Hop {
  url: string;
  status: number;
  location: string | null;
  setCookies: string[];
}

/**
 * A browser with one cookie jar per host. It follows redirects through the
 * API host and `/_ds/` routes, and stops at a site page (served by the edge,
 * which these tests do not run) or at any page that answers without a
 * redirect.
 */
class Browser {
  readonly jar = new Map<string, Map<string, string>>();
  /** Every Set-Cookie header received, by host. */
  readonly received = new Map<string, string[]>();

  constructor(private readonly t: TestApi) {}

  cookies(host: string): Map<string, string> {
    let jar = this.jar.get(host);
    if (!jar) this.jar.set(host, (jar = new Map()));
    return jar;
  }

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const target = new URL(url);
    const headers = new Headers(init.headers);
    const jar = this.cookies(target.host);
    if (jar.size > 0)
      headers.set(
        "Cookie",
        [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    const res = await this.t.app.request(url, { ...init, headers });
    const setCookies = res.headers.getSetCookie();
    this.received.set(target.host, [
      ...(this.received.get(target.host) ?? []),
      ...setCookies,
    ]);
    for (const cookie of setCookies) {
      const [pair] = cookie.split(";");
      const index = pair!.indexOf("=");
      const name = pair!.slice(0, index);
      const value = pair!.slice(index + 1);
      if (/max-age=0(;|$)/i.test(cookie) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  }

  /** Follows redirects from `url`; returns every hop and the last response. */
  async go(url: string): Promise<{ hops: Hop[]; last: Response }> {
    const hops: Hop[] = [];
    let current = url;
    for (let i = 0; i < 10; i++) {
      const res = await this.request(current);
      const location = res.headers.get("location");
      hops.push({
        url: current,
        status: res.status,
        location,
        setCookies: res.headers.getSetCookie(),
      });
      if (res.status !== 302 || !location) return { hops, last: res };
      const next = new URL(location, current);
      const isSitePage =
        next.host.endsWith(".apps.localhost:8080") &&
        !next.pathname.startsWith("/_ds/");
      if (isSitePage) return { hops, last: res };
      current = next.toString();
    }
    throw new Error("too many redirects");
  }

  /** Signs in on the API host. */
  async signIn(email: string, password: string): Promise<void> {
    const res = await this.request(`${API}/login`, {
      method: "POST",
      headers: {
        Origin: API,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ email, password, next: "/" }).toString(),
    });
    expect(res.status).toBe(302);
  }

  /** Posts a form found on an API page. */
  async postForm(path: string, fields: Record<string, string>) {
    return this.request(`${API}${path}`, {
      method: "POST",
      headers: {
        Origin: API,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
  }
}

/** The hidden fields of the consent page's form with `decision`. */
function consentFields(
  pageHtml: string,
  decision: "allow" | "cancel",
): Record<string, string> {
  const fields: Record<string, string> = {};
  const form = pageHtml
    .split("<form")
    .find((f) => f.includes(`value="${decision}"`))!;
  for (const m of form.matchAll(/name="([^"]+)"\s+value="([^"]*)"/g))
    fields[m[1]!] = m[2]!.replace(/&amp;/g, "&");
  return fields;
}

describe("site sign-in (spec/milestone-2/site-sign-in.md)", () => {
  let t: TestApi;
  let siteId: string;

  beforeEach(async () => {
    t = await testApi();
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" }))
        .status,
    ).toBe(201);
    siteId = (await t.registry.getSite("my-site"))!.id;
    await t.auth.createUser({
      id: "usr_cid",
      name: "Cid",
      email: "cid@example.com",
      password: "cid-password-123",
      emailVerified: false,
      canPublish: false,
      createdAt: t.clock().toISOString(),
    });
  });

  const invite = (email: string) =>
    t.call("POST", "/v1/sites/my-site/invites", t.ana.token, { email });

  /** Runs the flow up to the consent screen or the site, as `browser`. */
  async function signInToSite(browser: Browser, returnPath = "/notes/") {
    return browser.go(
      `${SITE}/_ds/login?return=${encodeURIComponent(returnPath)}`,
    );
  }

  async function allow(browser: Browser, consentHtml: string) {
    const res = await browser.postForm(
      "/authorize",
      consentFields(consentHtml, "allow"),
    );
    expect(res.status).toBe(302);
    return browser.go(new URL(res.headers.get("location")!).toString());
  }

  test("M2-SIGNIN-001 /_ds/login redirects to /authorize with PKCE and sets ds_auth", async () => {
    const res = await t.app.request(`${SITE}/_ds/login?return=/a.css`);
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${API}/authorize`);
    const q = location.searchParams;
    expect(q.get("site")).toBe("my-site");
    expect(q.get("redirect_uri")).toBe(`${SITE}/_ds/callback`);
    expect(q.get("state")).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("code_challenge_method")).toBe("S256");
    const cookie = res.headers
      .getSetCookie()
      .find((c) => c.startsWith("ds_auth="))!;
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Lax/);
    expect(cookie).toMatch(/; Path=\/_ds\//);
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)![1]);
    expect(maxAge).toBeLessThanOrEqual(600);
    expect(maxAge).toBeGreaterThan(0);
  });

  test("M2-SIGNIN-002 an invited user consents once and lands on the return path with ds_site", async () => {
    await invite("ben@example.com");
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    const { last } = await signInToSite(ben);
    expect(last.status).toBe(200);
    const consent = await last.text();
    expect(consent).toContain("<strong>my-site</strong> wants to know");

    const { hops } = await allow(ben, consent);
    const final = hops.at(-1)!;
    expect(final.url.startsWith(`${SITE}/_ds/callback?`)).toBe(true);
    expect(final.status).toBe(302);
    expect(final.location).toBe("/notes/");
    const cookie = final.setCookies.find((c) => c.startsWith("ds_site="))!;
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Lax/);
    expect(cookie).toMatch(/; Path=\/(;|$)/);
    expect(cookie).not.toMatch(/Domain=/i);
    expect(await t.registry.hasConsent(t.ben.id, siteId)).toBe(true);
  });

  test("M2-SIGNIN-003 a second sign-in after clearing site cookies asks no consent", async () => {
    await invite("ben@example.com");
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    await allow(ben, await (await signInToSite(ben)).last.text());
    ben.cookies("my-site.apps.localhost:8080").clear();
    const { hops } = await signInToSite(ben);
    expect(hops.at(-1)!.location).toBe("/notes/");
    expect(hops.every((h) => h.status === 302)).toBe(true);
  });

  test("M2-SIGNIN-004 and M2-SIGNIN-015 the owner goes straight through without any API page", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    const { hops } = await signInToSite(ana, "/");
    expect(hops.map((h) => h.status)).toEqual([302, 302, 302]);
    expect(hops.at(-1)!.location).toBe("/");
    expect(hops.at(-1)!.setCookies.some((c) => c.startsWith("ds_site="))).toBe(
      true,
    );
    expect(await t.registry.hasConsent(t.ana.id, siteId)).toBe(false);
  });

  test("M2-SIGNIN-005 an uninvited user sees the no-access page and never gets ds_site", async () => {
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    const { hops, last } = await signInToSite(ben);
    expect(last.status).toBe(403);
    const text = await last.text();
    expect(text).toContain("have access to my-site");
    expect(text).toContain("ben@example.com");
    expect(text).toContain("Sign out and use another account");
    expect(hops.at(-1)!.url.startsWith(`${API}/authorize`)).toBe(true);
    expect(
      (ben.received.get("my-site.apps.localhost:8080") ?? []).some((c) =>
        c.startsWith("ds_site="),
      ),
    ).toBe(false);
  });

  test("the no-access page looks the same for a missing site", async () => {
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    const query = new URLSearchParams({
      site: "no-such-site",
      redirect_uri: "http://no-such-site.apps.localhost:8080/_ds/callback",
      state: "abc",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
    });
    const res = await ben.request(`${API}/authorize?${query}`);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("have access to no-such-site");
  });

  test("M2-SIGNIN-006 an invited but unverified email is told to verify, then gets in", async () => {
    await invite("cid@example.com");
    const cid = new Browser(t);
    await cid.signIn("cid@example.com", "cid-password-123");
    const first = await signInToSite(cid);
    expect(first.last.status).toBe(403);
    expect(await first.last.text()).toContain("email is not verified");

    await t.auth.updateUser("usr_cid", { emailVerified: true });
    const second = await signInToSite(cid);
    expect(second.last.status).toBe(200);
    const { hops } = await allow(cid, await second.last.text());
    expect(hops.at(-1)!.location).toBe("/notes/");
  });

  test("M2-SIGNIN-007 any signed-in user gets into a signed-in site after consent", async () => {
    await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
      visibility: "signed-in",
    });
    const cid = new Browser(t);
    await cid.signIn("cid@example.com", "cid-password-123");
    const { last } = await signInToSite(cid);
    expect(last.status).toBe(200);
    const { hops } = await allow(cid, await last.text());
    expect(hops.at(-1)!.location).toBe("/notes/");
  });

  test("M2-SIGNIN-008 a bad redirect_uri or challenge method shows an error and never redirects", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    const base = {
      site: "my-site",
      redirect_uri: `${SITE}/_ds/callback`,
      state: "abc",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
    };
    for (const change of [
      { redirect_uri: `${OTHER}/_ds/callback` },
      { redirect_uri: "https://evil.example/_ds/callback" },
      { code_challenge_method: "plain" },
    ]) {
      const query = new URLSearchParams({ ...base, ...change });
      const res = await ana.request(`${API}/authorize?${query}`);
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.text()).toContain("not valid");
    }
  });

  test("M2-SIGNIN-009 Cancel reaches the callback with access_denied, sets no cookie, and asks again next time", async () => {
    await invite("ben@example.com");
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    const { last } = await signInToSite(ben);
    const res = await ben.postForm(
      "/authorize",
      consentFields(await last.text(), "cancel"),
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${SITE}/_ds/callback`);
    expect(location.searchParams.get("error")).toBe("access_denied");
    const cancelled = await ben.request(location.toString());
    expect(cancelled.status).toBe(200);
    expect(await cancelled.text()).toContain("Sign-in cancelled");
    expect(
      cancelled.headers.getSetCookie().some((c) => c.startsWith("ds_site=")),
    ).toBe(false);
    expect(await t.registry.hasConsent(t.ben.id, siteId)).toBe(false);
    const again = await signInToSite(ben);
    expect(await again.last.text()).toContain("wants to know");
  });

  async function codeUrl(browser: Browser, returnPath = "/") {
    const login = await browser.request(
      `${SITE}/_ds/login?return=${encodeURIComponent(returnPath)}`,
    );
    const authorize = await browser.request(login.headers.get("location")!);
    expect(authorize.status).toBe(302);
    return authorize.headers.get("location")!;
  }

  test("M2-SIGNIN-010 a callback whose state differs from ds_auth answers 400 and sets no session", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    const url = new URL(await codeUrl(ana));
    url.searchParams.set("state", "not-the-state");
    const res = await ana.request(url.toString());
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This sign-in link has expired");
    expect(
      res.headers.getSetCookie().some((c) => c.startsWith("ds_site=")),
    ).toBe(false);
  });

  test("M2-SIGNIN-011 a callback URL works only once", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    const url = await codeUrl(ana);
    const flowCookie = ana
      .cookies("my-site.apps.localhost:8080")
      .get("ds_auth")!;
    const first = await ana.request(url);
    expect(first.status).toBe(302);
    ana.cookies("my-site.apps.localhost:8080").set("ds_auth", flowCookie);
    ana.cookies("my-site.apps.localhost:8080").delete("ds_site");
    const second = await ana.request(url);
    expect(second.status).toBe(400);
    expect(
      second.headers.getSetCookie().some((c) => c.startsWith("ds_site=")),
    ).toBe(false);
  });

  test("M2-SIGNIN-012 a code is refused in a browser that started its own flow", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    const url = new URL(await codeUrl(ana));
    const attacker = new Browser(t);
    const login = await attacker.request(`${SITE}/_ds/login?return=/`);
    const state = new URL(login.headers.get("location")!).searchParams.get(
      "state",
    )!;
    url.searchParams.set("state", state);
    const res = await attacker.request(url.toString());
    expect(res.status).toBe(400);
    expect(
      res.headers.getSetCookie().some((c) => c.startsWith("ds_site=")),
    ).toBe(false);
  });

  test("M2-SIGNIN-013 an authorization code 61 seconds old cannot be redeemed", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    const url = await codeUrl(ana);
    t.clock.advance(61);
    const res = await ana.request(url);
    expect(res.status).toBe(400);
    const code = new URL(url).searchParams.get("code")!;
    expect(
      await t.registry.consumeAuthorizationCode(hashToken(code), {
        now: t.clock(),
      }),
    ).toBeNull();
  });

  test("M2-SIGNIN-014 unsafe return values end the sign-in at /", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    for (const value of [
      "//evil.example/",
      "https://evil.example/",
      "/\\evil.example",
      "\r\nSet-Cookie:x=1",
    ]) {
      const { hops } = await ana.go(
        `${SITE}/_ds/login?return=${encodeURIComponent(value)}`,
      );
      const final = hops.at(-1)!;
      expect(final.location, JSON.stringify(value)).toBe("/");
      expect(final.setCookies.some((c) => c.startsWith("x="))).toBe(false);
    }
  });

  test("M2-SIGNIN-016 signing out of the API host keeps the site session but the next sign-in needs the API host", async () => {
    const ana = new Browser(t);
    await ana.signIn("ana@example.com", "ana-password-123");
    await signInToSite(ana, "/");
    const res = await ana.postForm("/logout", {});
    expect(res.status).toBe(302);
    const session = await ana.request(`${SITE}/_ds/session`);
    expect(((await session.json()) as { user: unknown }).user).not.toBeNull();
    const { hops, last } = await signInToSite(ana, "/");
    expect(
      hops.some((h) => h.location?.startsWith("/login?next=%2Fauthorize")),
    ).toBe(true);
    expect(await last.text()).toContain("Sign in to dropsite");
  });

  test("without a platform session /authorize sends the browser to /login and back", async () => {
    const ben = new Browser(t);
    await invite("ben@example.com");
    const { hops, last } = await signInToSite(ben);
    expect(last.status).toBe(200);
    expect(hops.at(-1)!.url).toMatch(
      /^http:\/\/api\.localhost:8080\/login\?next=/,
    );
    const next = new URL(hops.at(-1)!.url).searchParams.get("next")!;
    const res = await ben.request(`${API}/login`, {
      method: "POST",
      headers: {
        Origin: API,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        email: "ben@example.com",
        password: "ben-password-123",
        next,
      }).toString(),
    });
    expect(res.headers.get("location")).toBe(next);
    const consent = await ben.go(`${API}${next}`);
    expect(await consent.last.text()).toContain("wants to know");
  });

  test("consent forms only work from the API origin", async () => {
    await invite("ben@example.com");
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    const { last } = await signInToSite(ben);
    const res = await ben.request(`${API}/authorize`, {
      method: "POST",
      headers: {
        Origin: SITE,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(
        consentFields(await last.text(), "allow"),
      ).toString(),
    });
    expect(res.status).toBe(403);
    expect(await t.registry.hasConsent(t.ben.id, siteId)).toBe(false);
  });

  test("site origins only serve /_ds/ routes, unclaimed names get the platform 404, and the API host has no /_ds/", async () => {
    const page = await t.app.request(`${SITE}/index.html`);
    expect(page.status).toBe(404);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    const unclaimed = await t.app.request(
      `http://free-name.apps.localhost:8080/_ds/login`,
    );
    expect(unclaimed.status).toBe(404);
    expect(unclaimed.headers.get("content-type")).toMatch(/text\/html/);
    const reserved = await t.app.request(
      `http://www.apps.localhost:8080/_ds/session`,
    );
    expect(reserved.status).toBe(404);
    const unknown = await t.app.request(`${SITE}/_ds/nothing`);
    expect(unknown.status).toBe(404);
    const onApi = await t.app.request(`${API}/_ds/login`);
    expect(onApi.status).toBe(404);
    expect(((await onApi.json()) as ErrorJson).error.code).toBe("not_found");
    const v1OnSite = await t.app.request(`${SITE}/v1/me`);
    expect(v1OnSite.status).toBe(404);
  });
});

describe("site sessions and site tokens", () => {
  let t: TestApi;
  let siteId: string;
  const siteAuth = () => createSiteAuth(t.config);
  const now = () => Math.floor(t.clock().getTime() / 1000);

  beforeEach(async () => {
    t = await testApi();
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    await t.call("POST", "/v1/sites", t.ana.token, { name: "other-site" });
    siteId = (await t.registry.getSite("my-site"))!.id;
    await t.call("POST", "/v1/sites/my-site/invites", t.ana.token, {
      email: "ben@example.com",
    });
    await t.registry.grantConsent(t.ben.id, siteId, { now: t.clock() });
  });

  function sessionCookie(
    claims: Partial<{
      site: string;
      sid: string;
      sub: string;
      iat: number;
    }> = {},
  ): string {
    return `ds_site=${siteAuth().signSession({
      site: "my-site",
      sid: siteId,
      sub: t.ben.id,
      iat: now(),
      ...claims,
    })}`;
  }

  const session = (cookie?: string, origin = SITE) =>
    t.app.request(`${origin}/_ds/session`, {
      headers: cookie ? { Cookie: cookie } : {},
    });

  interface SessionJson {
    site: string;
    apiUrl: string;
    visibility: string;
    user: {
      id: string;
      name: string;
      email: string;
      image: string | null;
    } | null;
    token: string | null;
    expiresAt: string | null;
    limits: { maxDocumentBytes: number; maxUploadBytes: number };
  }

  async function bensToken(): Promise<string> {
    const body = (await (await session(sessionCookie())).json()) as SessionJson;
    return body.token!;
  }

  test("M2-SESSION-001 without a session, /_ds/session answers 200 with nulls", async () => {
    const res = await session();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(await res.json()).toEqual({
      site: "my-site",
      apiUrl: `${API}/v1`,
      visibility: "private",
      user: null,
      token: null,
      expiresAt: null,
      limits: { maxDocumentBytes: 262144, maxUploadBytes: 10485760 },
    });
  });

  test("M2-SESSION-002 a signed-in member gets their user and a 15-minute site token", async () => {
    const res = await session(sessionCookie());
    const body = (await res.json()) as SessionJson;
    expect(body.user).toEqual({
      id: t.ben.id,
      name: "Ben",
      email: "ben@example.com",
      image: null,
    });
    expect(body.token).toMatch(/^ds_site_/);
    const expires = new Date(body.expiresAt!).getTime();
    expect(
      Math.abs(expires - (t.clock().getTime() + 15 * 60 * 1000)),
    ).toBeLessThanOrEqual(10_000);
  });

  test("M2-SESSION-003 a session cookie for site A means nothing on site B", async () => {
    const res = await session(sessionCookie(), OTHER);
    expect(((await res.json()) as SessionJson).user).toBeNull();
  });

  test("M2-SESSION-004 removing the invite ends the session and the site token", async () => {
    const token = await bensToken();
    expect(
      (
        await t.call(
          "DELETE",
          "/v1/sites/my-site/invites/ben%40example.com",
          t.ana.token,
        )
      ).status,
    ).toBe(204);
    const res = await session(sessionCookie());
    expect(((await res.json()) as SessionJson).user).toBeNull();
    expect(res.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^ds_site=; .*Max-Age=0/),
    );
    const api = await t.call("GET", "/v1/me", token);
    expect(api.status).toBe(403);
    expect(((await api.json()) as ErrorJson).error.code).toBe(
      "site_access_denied",
    );
  });

  test("M2-SESSION-006 a session older than 10 minutes is re-issued with a fresh iat", async () => {
    const res = await session(sessionCookie({ iat: now() - 11 * 60 }));
    const cookie = res.headers
      .getSetCookie()
      .find((c) => c.startsWith("ds_site=") && !/Max-Age=0/.test(c))!;
    expect(cookie).toBeDefined();
    const value = cookie.split(";")[0]!.slice("ds_site=".length);
    expect(siteAuth().verifySession(value)!.iat).toBe(now());
    const young = await session(sessionCookie({ iat: now() - 60 }));
    expect(young.headers.getSetCookie()).toEqual([]);
  });

  test("M2-SESSION-007 a session with iat 8 days ago is signed out", async () => {
    const res = await session(sessionCookie({ iat: now() - 8 * 86400 }));
    expect(((await res.json()) as SessionJson).user).toBeNull();
  });

  test("a tampered or foreign-key session cookie is signed out", async () => {
    const good = sessionCookie();
    const tampered = good.slice(0, -1) + (good.endsWith("A") ? "B" : "A");
    expect(
      ((await (await session(tampered)).json()) as SessionJson).user,
    ).toBeNull();
    const otherKey = createSiteAuth({
      authSecret: "another-secret-another-secret-another",
    }).signSession({ site: "my-site", sid: siteId, sub: t.ben.id, iat: now() });
    expect(
      ((await (await session(`ds_site=${otherKey}`)).json()) as SessionJson)
        .user,
    ).toBeNull();
  });

  test("M2-SESSION-008 /_ds/logout needs the site's own Origin", async () => {
    const logout = (origin?: string) =>
      t.app.request(`${SITE}/_ds/logout`, {
        method: "POST",
        headers: {
          Cookie: sessionCookie(),
          ...(origin ? { Origin: origin } : {}),
        },
      });
    const ok = await logout(SITE);
    expect(ok.status).toBe(204);
    expect(ok.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/^ds_site=; .*Max-Age=0/),
    );
    for (const origin of [undefined, OTHER]) {
      const res = await logout(origin);
      expect(res.status).toBe(403);
      expect(((await res.json()) as ErrorJson).error.code).toBe(
        "forbidden_origin",
      );
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });

  test("M2-SESSION-009 withdrawing consent stops the site token and the next sign-in asks again", async () => {
    const token = await bensToken();
    expect(
      (await t.call("DELETE", "/v1/consents/my-site", t.ben.token)).status,
    ).toBe(204);
    const api = await t.call("GET", "/v1/me", token);
    expect(api.status).toBe(403);
    expect(((await api.json()) as ErrorJson).error.code).toBe(
      "site_access_denied",
    );
    const list = (await (
      await t.call("GET", "/v1/consents", t.ben.token)
    ).json()) as {
      consents: unknown[];
    };
    expect(list.consents).toEqual([]);
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    const { last } = await ben.go(`${SITE}/_ds/login?return=/`);
    expect(await last.text()).toContain("wants to know");
  });

  test("M2-SESSION-010 a re-claimed name does not accept the old session or token", async () => {
    const token = await bensToken();
    const cookie = sessionCookie();
    await t.call("DELETE", "/v1/sites/my-site", t.ana.token);
    await t.call("POST", "/v1/sites", t.ana.token, {
      name: "my-site",
      visibility: "signed-in",
    });
    const newId = (await t.registry.getSite("my-site"))!.id;
    await t.registry.grantConsent(t.ben.id, newId, { now: t.clock() });
    expect(
      ((await (await session(cookie)).json()) as SessionJson).user,
    ).toBeNull();
    const api = await t.call(
      "GET",
      "/v1/sites/my-site/collections/notes/documents",
      token,
    );
    expect(api.status).toBe(401);
  });

  test("M2-SESSION-011 no /_ds/ or API response carries the platform session or an account token", async () => {
    const ben = new Browser(t);
    await ben.signIn("ben@example.com", "ben-password-123");
    const platformCookie = ben.cookies("api.localhost:8080").get("ds_session")!;
    const { hops } = await ben.go(`${SITE}/_ds/login?return=/`);
    const res = await ben.request(`${SITE}/_ds/session`);
    const text = await res.text();
    const body = JSON.parse(text) as SessionJson;
    const me = await t.call("GET", "/v1/me", body.token!);
    const everything = [
      text,
      await me.text(),
      ...hops.flatMap((h) => h.setCookies),
      ...(ben.received.get("my-site.apps.localhost:8080") ?? []),
    ].join("\n");
    expect(everything).not.toContain(platformCookie);
    expect(everything).not.toContain("ds_session");
    expect(everything).not.toMatch(/ds_(pat|cli)_/);
  });

  test("M2-TOKEN-007 a site token cannot call account operations", async () => {
    const token = await bensToken();
    for (const [method, path] of [
      ["GET", "/v1/sites"],
      ["POST", "/v1/sites"],
      ["GET", "/v1/tokens"],
      ["POST", "/v1/sites/my-site/deploys"],
    ] as const) {
      const res = await t.call(
        method,
        path,
        token,
        method === "POST" ? {} : undefined,
      );
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(((await res.json()) as ErrorJson).error.code).toBe(
        "token_not_allowed",
      );
    }
  });

  test("M2-TOKEN-008 a site token for site A on site B's data answers 404 site_not_found", async () => {
    const token = await bensToken();
    const res = await t.call(
      "GET",
      "/v1/sites/other-site/collections/notes/documents",
      token,
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorJson).error.code).toBe("site_not_found");
  });

  test("M2-TOKEN-009 a tampered or expired site token answers 401 unauthenticated", async () => {
    const token = await bensToken();
    const tampered = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
    const expired = siteAuth().signToken({
      site: "my-site",
      sid: siteId,
      sub: t.ben.id,
      exp: now() - 1,
    });
    for (const value of [tampered, expired]) {
      const res = await t.call("GET", "/v1/me", value);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      const body = (await res.json()) as ErrorJson;
      expect(body.error.code).toBe("unauthenticated");
      expect(Object.keys(body.error).sort()).toEqual([
        "code",
        "message",
        "requestId",
      ]);
    }
  });

  test("M2-TOKEN-010 the owner's site token works on GET /me", async () => {
    const token = siteAuth().signToken({
      site: "my-site",
      sid: siteId,
      sub: t.ana.id,
      exp: now() + 900,
    });
    const res = await t.call("GET", "/v1/me", token);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }).id).toBe(t.ana.id);
  });
});
