import { beforeAll, expect, test } from "vitest";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import {
  apiOrigin,
  Browser,
  formFields,
  rawRequest,
  type BrowserResponse,
} from "../src/browser.js";
import { config, COOKIE, onAws } from "../src/config.js";
import {
  adminCommand,
  cast,
  invite,
  liveSite,
  signInToSite,
  signUp,
  siteOrigin,
  siteToken,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

const authorizeLocation = (res: BrowserResponse) =>
  new URL(res.header("location")!);

/** The callback URL with a code for `person` (who must be able to enter `site`). */
async function codeUrl(person: Person, site: string): Promise<string> {
  const login = await person.browser.request(
    `${siteOrigin(site)}/_ds/login?return=%2F`,
  );
  const authorize = await person.browser.request(login.header("location")!);
  expect(authorize.status).toBe(302);
  const location = authorize.header("location")!;
  expect(location).toContain("/_ds/callback?");
  return location;
}

const setsSiteCookie = (res: BrowserResponse) =>
  res.setCookies.some((c) => c.startsWith(`${COOKIE.site}=`));

describeProfile("default", "site sign-in (M2-SIGNIN)", () => {
  let ana: Person;
  let ben: Person;
  let cid: Person;
  let dee: Person;
  let site: string;

  beforeAll(async () => {
    ({ ana, ben, cid, dee } = await cast());
    site = await liveSite(ana, "private");
    await invite(ana, site, ben.email);
  });

  test("M2-SIGNIN-001 /_ds/login redirects to /authorize with PKCE and sets ds_auth", async () => {
    const res = await rawRequest(
      `${siteOrigin(site)}/_ds/login?return=%2Fa.css`,
    );
    expect(res.status).toBe(302);
    const target = authorizeLocation(res);
    expect(`${target.origin}${target.pathname}`).toBe(`${apiOrigin}/authorize`);
    expect(target.searchParams.get("site")).toBe(site);
    expect(target.searchParams.get("redirect_uri")).toBe(
      `${siteOrigin(site)}/_ds/callback`,
    );
    expect(target.searchParams.get("state")).toBeTruthy();
    expect(target.searchParams.get("code_challenge")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(target.searchParams.get("code_challenge_method")).toBe("S256");
    const cookie = res.setCookies.find((c) => c.startsWith("ds_auth="))!;
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Lax/i);
    expect(cookie).toMatch(/;\s*Path=\/_ds\//i);
    const maxAge = Number(/Max-Age=(\d+)/i.exec(cookie)?.[1]);
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(600);
  });

  test("M2-SIGNIN-002 an invited user consents once and lands on the return path with ds_site", async () => {
    const first = await ben.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2Fa.css`,
    );
    expect(first.last.url.startsWith(`${apiOrigin}/authorize`)).toBe(true);
    expect(first.last.text).toContain(site);
    expect(first.last.text).toContain('value="allow"');
    const allowed = await ben.browser.postForm(
      "/authorize",
      formFields(first.last.text, 'value="allow"'),
    );
    expect(allowed.last.url).toBe(`${siteOrigin(site)}/a.css`);
    expect(allowed.last.status).toBe(200);
    expect(allowed.last.text).toBe("body{color:red}");
    const callback = allowed.hops.find((h) => h.url.includes("/_ds/callback"));
    expect(callback).toBeDefined();
    expect(ben.browser.cookie(siteOrigin(site), COOKIE.site)).toBeTruthy();
  });

  test("M2-SIGNIN-002 the ds_site cookie is HttpOnly, SameSite=Lax, Path=/ and host-only", async () => {
    const person = await signUp("Kai");
    await invite(ana, site, person.email);
    const flow = await person.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    const fields = formFields(flow.last.text, 'value="allow"');
    const posted = await person.browser.postForm("/authorize", fields, {
      follow: false,
    });
    const callback = await person.browser.request(
      posted.first.header("location")!,
    );
    const cookie = callback.setCookies.find((c) =>
      c.startsWith(`${COOKIE.site}=`),
    )!;
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Lax/i);
    expect(cookie).toMatch(/;\s*Path=\/(;|$)/i);
    expect(cookie).not.toMatch(/;\s*Domain=/i);
  });

  test("M2-SIGNIN-003 a second sign-in after clearing site cookies asks no consent", async () => {
    ben.browser.clear(siteOrigin(site));
    const again = await signInToSite(ben, site);
    expect(again.consented).toBe(false);
    expect(again.last.status).toBe(200);
  });

  test("M2-SIGNIN-004 the owner signs in without a consent screen", async () => {
    const own = await signInToSite(ana, site);
    expect(own.consented).toBe(false);
    expect(own.last.text).toBe(`<h1>${site}</h1>`);
  });

  test("M2-SIGNIN-005 an uninvited user sees the no-access page and never gets ds_site", async () => {
    const { hops, last } = await dee.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    expect(last.url.startsWith(`${apiOrigin}/authorize`)).toBe(true);
    expect(last.status).toBe(403);
    expect(last.header("location")).toBeUndefined();
    expect(hops.some((h) => h.url.includes("/_ds/callback"))).toBe(false);
    expect(dee.browser.cookie(siteOrigin(site), COOKIE.site)).toBeUndefined();
  });

  test("M2-SIGNIN-006 an invited but unverified email is told to verify, then gets in", async () => {
    const unverified = await signUp("Lou", { verified: false });
    await invite(ana, site, unverified.email);
    const blocked = await unverified.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    expect(blocked.last.status).toBe(403);
    expect(blocked.last.text.toLowerCase()).toContain("verif");
    adminCommand(`users verify-email --email ${unverified.email}`);
    const after = await signInToSite(unverified, site);
    expect(after.last.status).toBe(200);
    expect(after.last.text).toBe(`<h1>${site}</h1>`);
  });

  test("M2-SIGNIN-007 any signed-in user gets into a signed-in site after consent", async () => {
    const open = await liveSite(ana, "signed-in");
    const res = await signInToSite(cid, open);
    expect(res.consented).toBe(true);
    expect(res.last.status).toBe(200);
    expect(res.last.text).toBe(`<h1>${open}</h1>`);
  });

  test("M2-SIGNIN-008 a bad redirect_uri or challenge method shows an error and never redirects", async () => {
    const other = await liveSite(ana, "private");
    const base = {
      site,
      redirect_uri: `${siteOrigin(site)}/_ds/callback`,
      state: "abc",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
    };
    for (const change of [
      { redirect_uri: `${siteOrigin(other)}/_ds/callback` },
      { redirect_uri: "https://evil.example/_ds/callback" },
      { code_challenge_method: "plain" },
    ]) {
      const query = new URLSearchParams({ ...base, ...change });
      const res = await ana.browser.request(`${apiOrigin}/authorize?${query}`);
      expect(res.status, JSON.stringify(change)).toBe(400);
      expect(res.header("location")).toBeUndefined();
    }
  });

  test("M2-SIGNIN-009 Cancel reaches the callback with access_denied, sets no cookie, and asks again next time", async () => {
    const person = await signUp("Max");
    await invite(ana, site, person.email);
    const flow = await person.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    const cancelled = await person.browser.postForm(
      "/authorize",
      formFields(flow.last.text, 'value="cancel"'),
    );
    const callback = cancelled.hops.find((h) =>
      h.url.includes("/_ds/callback"),
    );
    expect(callback?.url).toContain("error=access_denied");
    expect(
      person.browser.cookie(siteOrigin(site), COOKIE.site),
    ).toBeUndefined();
    const again = await person.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    expect(again.last.text).toContain('value="allow"');
  });

  test("M2-SIGNIN-010 a callback whose state differs from ds_auth answers 400 and sets no session", async () => {
    const url = new URL(await codeUrl(ana, site));
    url.searchParams.set("state", "not-the-state");
    const res = await ana.browser.request(url.toString());
    expect(res.status).toBe(400);
    expect(setsSiteCookie(res)).toBe(false);
  });

  test("M2-SIGNIN-011 a callback URL works only once", async () => {
    const url = await codeUrl(ana, site);
    // The same cookies for both requests: the flow cookie, no site session.
    const jar = ana.browser.cookies(new URL(siteOrigin(site)).host);
    const flowCookie = jar.get("ds_auth")!;
    const first = await ana.browser.request(url);
    expect(first.status).toBe(302);
    expect(setsSiteCookie(first)).toBe(true);
    jar.set("ds_auth", flowCookie);
    jar.delete(COOKIE.site);
    const second = await ana.browser.request(url);
    expect(second.status).toBe(400);
    expect(setsSiteCookie(second)).toBe(false);
  });

  test("M2-SIGNIN-012 a code is refused in a browser that started its own flow", async () => {
    const url = new URL(await codeUrl(ana, site));
    const attacker = new Browser();
    const login = await attacker.request(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    url.searchParams.set(
      "state",
      authorizeLocation(login).searchParams.get("state")!,
    );
    const res = await attacker.request(url.toString());
    expect(res.status).toBe(400);
    expect(setsSiteCookie(res)).toBe(false);
  });

  test("M2-SIGNIN-014 unsafe return values end the sign-in at /", async () => {
    for (const value of [
      "//evil.example/",
      "https://evil.example/",
      "/\\evil.example",
      "\r\nSet-Cookie:x=1",
    ]) {
      const { hops } = await ana.browser.go(
        `${siteOrigin(site)}/_ds/login?return=${encodeURIComponent(value)}`,
      );
      const callback = hops.find((h) => h.url.includes("/_ds/callback"));
      expect(callback?.location, JSON.stringify(value)).toBe("/");
      expect(ana.browser.cookie(siteOrigin(site), "x")).toBeUndefined();
    }
  });

  test("M2-SIGNIN-015 with a platform session the owner never sees an API page", async () => {
    const { hops, last } = await ana.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    for (const hop of hops.filter((h) => h.url.startsWith(apiOrigin)))
      expect(hop.status).toBe(302);
    expect(last.text).toBe(`<h1>${site}</h1>`);
  });

  test("M2-SIGNIN-016 signing out of the API host keeps the site session; the next sign-in needs the API host", async () => {
    const owner = await signUp("Noa");
    const own = await liveSite(owner, "private");
    await signInToSite(owner, own);
    const out = await owner.browser.postForm(
      "/logout",
      { next: "/" },
      { follow: false },
    );
    expect(out.first.status).toBe(302);
    const page = await owner.browser.request(`${siteOrigin(own)}/`);
    expect(page.status).toBe(200);
    owner.browser.clear(siteOrigin(own));
    const { last } = await owner.browser.go(
      `${siteOrigin(own)}/_ds/login?return=%2F`,
    );
    expect(new URL(last.url).pathname).toBe("/login");
  });
});

describeProfile("default", "site sessions (M2-SESSION)", () => {
  let ana: Person;
  let ben: Person;
  let site: string;
  let other: string;

  beforeAll(async () => {
    ({ ana, ben } = await cast());
    site = await liveSite(ana, "private");
    other = await liveSite(ana, "private");
    await invite(ana, site, ben.email);
    await invite(ana, other, ben.email);
  });

  test("M2-SESSION-001 without a session, /_ds/session answers 200 with nulls", async () => {
    const res = await rawRequest(`${siteOrigin(site)}/_ds/session`);
    expect(res.status).toBe(200);
    expect(res.header("cache-control")).toBe("no-store");
    const body = res.json();
    expect(body).toMatchObject({
      site,
      apiUrl: config.apiUrl,
      visibility: "private",
      user: null,
      token: null,
      expiresAt: null,
    });
    expect(body.limits).toMatchObject({
      maxDocumentBytes: expect.any(Number),
      maxUploadBytes: expect.any(Number),
    });
  });

  test("M2-SESSION-002 a signed-in member gets their user and a 15-minute site token", async () => {
    await signInToSite(ben, site);
    const before = Date.now();
    const body = (
      await ben.browser.request(`${siteOrigin(site)}/_ds/session`)
    ).json();
    expect(body.user).toEqual({
      id: ben.id,
      name: "Ben",
      email: ben.email,
      image: null,
    });
    expect(body.token).toMatch(/^ds_site_/);
    const remaining = Date.parse(body.expiresAt) - before;
    expect(Math.abs(remaining - 15 * 60 * 1000)).toBeLessThanOrEqual(10_000);
  });

  test("M2-SESSION-003 a session cookie for site A means nothing on site B", async () => {
    await signInToSite(ben, site);
    const cookie = ben.browser.cookie(siteOrigin(site), COOKIE.site)!;
    const res = await rawRequest(`${siteOrigin(other)}/_ds/session`, {
      headers: { cookie: `${COOKIE.site}=${cookie}` },
    });
    expect(res.json().user).toBeNull();
  });

  test("M2-SESSION-004 removing the invite ends the session and the site token", async () => {
    const own = await liveSite(ana, "private");
    const person = await signUp("Oli");
    await invite(ana, own, person.email);
    const token = await siteToken(person, own);
    await api(
      "DELETE",
      `/sites/${own}/invites/${encodeURIComponent(person.email)}`,
      { token: ana.token },
    );
    const session = await person.browser.request(
      `${siteOrigin(own)}/_ds/session`,
    );
    expect(session.json().user).toBeNull();
    expect(
      session.setCookies.some((c) =>
        new RegExp(`^${COOKIE.site}=;|Max-Age=0`, "i").test(c),
      ),
    ).toBe(true);
    const res = await api("GET", `/sites/${own}/collections/x/documents`, {
      token,
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("site_access_denied");
  });

  test("M2-SESSION-008 /_ds/logout needs the site's own Origin", async () => {
    await signInToSite(ben, site);
    for (const origin of [undefined, siteOrigin(other)]) {
      const res = await ben.browser.request(`${siteOrigin(site)}/_ds/logout`, {
        method: "POST",
        headers: origin ? { origin } : {},
      });
      expect(res.status).toBe(403);
      expect(res.json().error.code).toBe("forbidden_origin");
      expect(ben.browser.cookie(siteOrigin(site), COOKIE.site)).toBeTruthy();
    }
    const res = await ben.browser.request(`${siteOrigin(site)}/_ds/logout`, {
      method: "POST",
      headers: { origin: siteOrigin(site) },
    });
    expect(res.status).toBe(204);
    expect(ben.browser.cookie(siteOrigin(site), COOKIE.site)).toBeUndefined();
  });

  test("M2-SESSION-009 withdrawing consent ends the site token and asks again", async () => {
    const own = await liveSite(ana, "signed-in");
    const person = await signUp("Pia");
    const token = await siteToken(person, own);
    expect(
      (await api("DELETE", `/consents/${own}`, { token: person.token })).status,
    ).toBe(204);
    const res = await api("GET", `/sites/${own}/collections/x/documents`, {
      token,
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("site_access_denied");
    person.browser.clear(siteOrigin(own));
    expect((await signInToSite(person, own)).consented).toBe(true);
    await api("DELETE", `/consents/${own}`, { token: person.token });
    const consents = await api("GET", "/consents", { token: person.token });
    expect(
      consents.body.consents.map((c: { site: string }) => c.site),
    ).not.toContain(own);
  });

  test("M2-SESSION-010 a site claimed again does not accept the old session or token", async () => {
    const own = await liveSite(ana, "private");
    await invite(ana, own, ben.email);
    const token = await siteToken(ben, own);
    await api("DELETE", `/sites/${own}`, { token: ana.token });
    await api("POST", "/sites", { token: ana.token, body: { name: own } });
    await invite(ana, own, ben.email);
    const session = await ben.browser.request(`${siteOrigin(own)}/_ds/session`);
    expect(session.json().user).toBeNull();
    const res = await api("GET", `/sites/${own}/collections/x/documents`, {
      token,
    });
    expect(res.status).toBe(401);
  });

  test("M2-SESSION-011 no /_ds/ or API response carries the platform cookie or an account token", async () => {
    const token = await siteToken(ben, site);
    const responses = [
      await ben.browser.request(`${siteOrigin(site)}/_ds/session`),
      await ben.browser.request(`${siteOrigin(site)}/`),
      await rawRequest(`${config.apiUrl}/me`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    ];
    for (const res of responses) {
      const all = `${JSON.stringify(res.headers)}${res.text}`;
      expect(all).not.toContain("ds_session");
      expect(all).not.toMatch(/ds_(pat|cli)_/);
      expect(all).not.toContain(ben.token);
    }
  });
});

describeProfile("default", "edge (M2-EDGE)", () => {
  let ana: Person;
  let ben: Person;
  let site: string;

  beforeAll(async () => {
    ({ ana, ben } = await cast());
    site = await liveSite(ana, "private");
    await invite(ana, site, ben.email);
    await signInToSite(ben, site);
  });

  test("M2-EDGE-001 without a session every path redirects to sign-in with its path and query", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const path of ["/", "/a.css", "/missing.txt", "/docs?x=1"]) {
        const res = await rawRequest(`${siteOrigin(site)}${path}`, { method });
        expect(res.status, `${method} ${path}`).toBe(302);
        expect(res.header("location")).toBe(
          `/_ds/login?return=${encodeURIComponent(path)}`,
        );
        expect(res.header("cache-control")).toBe("no-store");
      }
    }
  });

  test("M2-EDGE-002 a signed-in site redirects visitors without a session", async () => {
    const open = await liveSite(ana, "signed-in");
    const res = await rawRequest(`${siteOrigin(open)}/`);
    expect(res.status).toBe(302);
    expect(res.header("location")).toBe("/_ds/login?return=%2F");
  });

  test("M2-EDGE-003 POST on a private site is 405 with Allow: GET, HEAD", async () => {
    const res = await rawRequest(`${siteOrigin(site)}/`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.header("allow")).toBe("GET, HEAD");
  });

  test("M2-EDGE-004 a member's pages are private caches without Set-Cookie", async () => {
    const page = await ben.browser.request(`${siteOrigin(site)}/`);
    expect(page.status).toBe(200);
    expect(page.header("cache-control")).toBe("private, no-cache");
    expect(page.setCookies).toEqual([]);
    const css = await ben.browser.request(`${siteOrigin(site)}/a.css`);
    expect(css.header("cache-control")).toBe("private, max-age=60");
    expect(css.setCookies).toEqual([]);
  });

  test("M2-EDGE-005 a session for site A is not accepted on site B", async () => {
    const other = await liveSite(ana, "private");
    await invite(ana, other, ben.email);
    const cookie = ben.browser.cookie(siteOrigin(site), COOKIE.site)!;
    const res = await rawRequest(`${siteOrigin(other)}/`, {
      headers: { cookie: `${COOKIE.site}=${cookie}` },
    });
    expect(res.status).toBe(302);
    expect(res.header("location")).toMatch(/^\/_ds\/login/);
  });

  test("M2-EDGE-006 a private site with no live deploy is the platform 404 for its owner", async () => {
    const empty = `${site}-e`;
    await api("POST", "/sites", { token: ana.token, body: { name: empty } });
    const { last } = await signInToSite(ana, empty);
    expect(last.status).toBe(404);
    expect(last.header("content-type")).toMatch(/text\/html/);
  });

  test("M2-EDGE-009 /_ds/session and /_ds/logout answer 405 to the wrong method", async () => {
    const post = await rawRequest(`${siteOrigin(site)}/_ds/session`, {
      method: "POST",
      headers: { origin: siteOrigin(site) },
    });
    expect(post.status).toBe(405);
    expect(post.header("allow")).toBe("GET, HEAD");
    const get = await rawRequest(`${siteOrigin(site)}/_ds/logout`);
    expect(get.status).toBe(405);
    expect(get.header("allow")).toBe("POST");
  });

  test("M2-EDGE-010 /_ds/login on unclaimed and reserved names is the platform 404", async () => {
    const platform404 = await rawRequest(`${siteOrigin(`${site}-never`)}/`);
    for (const name of [`${site}-never`, "www"]) {
      const res = await rawRequest(`${siteOrigin(name)}/_ds/login`);
      expect(res.status, name).toBe(404);
      expect(res.text).toBe(platform404.text);
    }
  });

  test("M2-EDGE-011 a forged site session is sent to sign in", async () => {
    const cookie = ben.browser.cookie(siteOrigin(site), COOKIE.site)!;
    const forged = `${cookie.slice(0, -2)}${cookie.endsWith("AA") ? "BB" : "AA"}`;
    const res = await rawRequest(`${siteOrigin(site)}/`, {
      headers: { cookie: `${COOKIE.site}=${forged}` },
    });
    expect(res.status).toBe(302);
    expect(res.header("location")).toMatch(/^\/_ds\/login/);
  });
});

describeProfile("default", "CORS (M2-CORS)", () => {
  let ana: Person;
  let site: string;
  let other: string;

  beforeAll(async () => {
    ({ ana } = await cast());
    site = await liveSite(ana, "private");
    other = await liveSite(ana, "private");
  });

  const preflight = (path: string, origin: string, method = "POST") =>
    rawRequest(`${config.apiUrl}${path}`, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": method,
        "access-control-request-headers": "authorization, content-type",
      },
    });

  test("M2-CORS-001 a preflight from the site's origin is allowed for 10 minutes, without credentials", async () => {
    const res = await preflight(
      `/sites/${site}/collections/x/documents`,
      siteOrigin(site),
    );
    expect(res.status).toBe(204);
    expect(res.header("access-control-allow-origin")).toBe(siteOrigin(site));
    expect(res.header("access-control-allow-methods")).toMatch(/POST/);
    expect(res.header("access-control-allow-headers")?.toLowerCase()).toMatch(
      /authorization/,
    );
    expect(res.header("access-control-max-age")).toBe("600");
    expect(res.header("access-control-allow-credentials")).toBeUndefined();
  });

  test("M2-CORS-002 a preflight from another site's origin is refused without CORS headers", async () => {
    const res = await preflight(
      `/sites/${site}/collections/x/documents`,
      siteOrigin(other),
    );
    expect(res.status).toBe(403);
    expect(res.json().error.code).toBe("origin_not_allowed");
    expect(res.header("access-control-allow-origin")).toBeUndefined();
  });

  test("M2-CORS-003 a failed data request from the site carries the CORS header", async () => {
    const res = await rawRequest(
      `${config.apiUrl}/sites/${site}/collections/x/documents`,
      { method: "POST", headers: { origin: siteOrigin(site) }, body: "{}" },
    );
    expect(res.status).toBe(401);
    expect(res.header("access-control-allow-origin")).toBe(siteOrigin(site));
  });

  test("M2-CORS-004 other API routes carry no CORS headers", async () => {
    const res = await rawRequest(`${config.apiUrl}/sites`, {
      headers: {
        origin: siteOrigin(site),
        authorization: `Bearer ${ana.token}`,
      },
    });
    expect(res.status).toBe(200);
    expect(res.header("access-control-allow-origin")).toBeUndefined();
  });

  test("M2-CORS-005 file upload URLs allow PUT from the bound site; deploy upload URLs do not", async () => {
    const file = await api("POST", `/sites/${site}/files`, {
      token: ana.token,
      body: {
        name: "a.txt",
        size: 1,
        contentType: "text/plain",
        sha256:
          "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
      },
    });
    expect(file.status).toBe(201);
    const url = new URL(file.body.upload.url);
    const allowed = await rawRequest(url.toString(), {
      method: "OPTIONS",
      headers: {
        origin: siteOrigin(site),
        "access-control-request-method": "PUT",
        "access-control-request-headers": "content-type",
      },
    });
    expect(allowed.header("access-control-allow-origin")).toBe(
      siteOrigin(site),
    );
    expect(allowed.header("access-control-allow-methods")).toMatch(/PUT/);
    expect(
      allowed.header("access-control-allow-headers")?.toLowerCase(),
    ).toMatch(/content-type/);

    // The S3 bucket has one rule, for every site origin.
    if (onAws) {
      const other = siteOrigin(uniqueName("other"));
      const any = await rawRequest(url.toString(), {
        method: "OPTIONS",
        headers: { origin: other, "access-control-request-method": "PUT" },
      });
      expect(any.header("access-control-allow-origin")).toBe(other);
      return;
    }

    const deploy = await api("POST", `/sites/${site}/deploys`, {
      token: ana.token,
      body: {
        files: [
          {
            path: "x.txt",
            hash: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
            size: 1,
          },
        ],
      },
    });
    const deployUrl = deploy.body.uploads[0]?.url as string | undefined;
    if (deployUrl) {
      const refused = await rawRequest(deployUrl, {
        method: "OPTIONS",
        headers: {
          origin: siteOrigin(site),
          "access-control-request-method": "PUT",
        },
      });
      expect(refused.header("access-control-allow-origin")).toBeUndefined();
    }
  });
});
