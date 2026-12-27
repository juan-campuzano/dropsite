import { beforeAll, describe, expect, test } from "vitest";
import { COOKIE } from "../src/config.js";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import { apiOrigin, Browser, formFields } from "../src/browser.js";
import {
  linkIn,
  mailpitUrl,
  messagesTo,
  waitForMessages,
} from "../src/mailpit.js";
import {
  adminCommand,
  cast,
  deviceToken,
  liveSite,
  signUp,
  siteOrigin,
  siteToken,
  startDevice,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

/** A password sign-in on the API host; counts toward the per-IP limit. */
async function passwordSignIn(
  browser: Browser,
  email: string,
  password: string,
  next = "/",
) {
  return browser.postForm(
    "/login",
    { email, password, next },
    { follow: false },
  );
}

describeProfile("default", "accounts (M2-ACCT)", () => {
  let ana: Person;
  let ben: Person;
  let cid: Person;

  beforeAll(async () => {
    ({ ana, ben, cid } = await cast());
  });

  test("M2-ACCT-001 a sign-up signs in on the API host; its device token reports an unverified non-publisher", async () => {
    const browser = new Browser();
    const email = `${uniqueName("signup")}@example.com`;
    const { first } = await browser.postForm(
      "/signup",
      { name: "New", email, password: "0123456789", next: "/" },
      { follow: false },
    );
    expect(first.status).toBe(302);
    expect(browser.cookie(apiOrigin, COOKIE.session)).toBeTruthy();
    const person = { browser } as Person;
    const token = await deviceToken(person);
    const me = await api("GET", "/me", { token });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      email,
      emailVerified: false,
      canPublish: false,
    });
  });

  test("M2-ACCT-005 the session cookie is HttpOnly, SameSite=Lax, Path=/, host-only, and never sent to a site", async () => {
    const browser = new Browser();
    const res = await passwordSignIn(browser, ana.email, ana.password);
    expect(res.first.status).toBe(302);
    const cookie = res.first.setCookies.find((c) =>
      c.startsWith(`${COOKIE.session}=`),
    );
    expect(cookie).toBeDefined();
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Lax/i);
    expect(cookie).toMatch(/;\s*Path=\/(;|$)/i);
    expect(cookie).not.toMatch(/;\s*Domain=/i);
    // Host-only: the browser keeps it for the API host alone.
    const site = await liveSite(ana, "public");
    expect(browser.cookies(new URL(siteOrigin(site)).host).size).toBe(0);
  });

  test("M2-ACCT-006 the platform session cookie alone does not authenticate the API", async () => {
    const cookie = `${COOKIE.session}=${ana.browser.cookie(apiOrigin, COOKIE.session)}`;
    const res = await api("GET", "/me", { headers: { cookie } });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("unauthenticated");
  });

  test("M2-ACCT-009 a user created without a password is a verified publisher and can sign in after set-password", async () => {
    const email = `${uniqueName("admin")}@example.com`;
    adminCommand(`users create --email ${email} --name Ivy`);
    const token = adminCommand(`tokens create --email ${email}`);
    expect((await api("GET", "/me", { token })).body).toMatchObject({
      emailVerified: true,
      canPublish: true,
    });
    const password = "ivy-password-123";
    const { execSync } = await import("node:child_process");
    const { config } = await import("../src/config.js");
    execSync(`${config.admin} users set-password --email ${email}`, {
      input: `${password}\n`,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const res = await passwordSignIn(new Browser(), email, password);
    expect(res.first.status).toBe(302);
  });

  test("M2-ACCT-010 Cid cannot claim until the operator allows publishing", async () => {
    const name = uniqueName("cid");
    const refused = await api("POST", "/sites", {
      token: cid.token,
      body: { name },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("publishing_not_allowed");
    adminCommand(`users allow-publish --email ${cid.email}`);
    const allowed = await api("POST", "/sites", {
      token: cid.token,
      body: { name },
    });
    expect(allowed.status).toBe(201);
    adminCommand(`users deny-publish --email ${cid.email}`);
  });

  test("M2-ACCT-012 platform forms posted from another origin answer 403 and change nothing", async () => {
    const evil = "https://evil.example";
    const logout = await ana.browser.postForm(
      "/logout",
      { next: "/" },
      { origin: evil, follow: false },
    );
    expect(logout.first.status).toBe(403);
    expect(ana.browser.cookie(apiOrigin, COOKIE.session)).toBeTruthy();

    const start = await startDevice("evil test");
    const page = await ana.browser.go(
      `${apiOrigin}/device?code=${start.userCode}`,
    );
    const approve = await ana.browser.postForm(
      "/device",
      formFields(page.last.text, 'value="approve"'),
      { origin: evil, follow: false },
    );
    expect(approve.first.status).toBe(403);
    expect(
      (
        await api("POST", "/auth/device/token", {
          body: { deviceCode: start.deviceCode },
        })
      ).body.error.code,
    ).toBe("authorization_pending");

    const site = await liveSite(ana, "private");
    await api("POST", `/sites/${site}/invites`, {
      token: ana.token,
      body: { email: ben.email },
    });
    const flow = await ben.browser.go(
      `${siteOrigin(site)}/_ds/login?return=%2F`,
    );
    expect(flow.last.text).toContain('value="allow"');
    const allow = await ben.browser.postForm(
      "/authorize",
      formFields(flow.last.text, 'value="allow"'),
      { origin: evil, follow: false },
    );
    expect(allow.first.status).toBe(403);
    const consents = await api("GET", "/consents", { token: ben.token });
    expect(
      consents.body.consents.map((c: { site: string }) => c.site),
    ).not.toContain(site);
  });

  test("M2-ACCT-013 platform pages forbid framing", async () => {
    // Ben's site, so Ana sees the no-access page rather than a redirect.
    const site = await liveSite(ben, "private");
    const pages = [
      `${apiOrigin}/login`,
      `${apiOrigin}/signup`,
      `${apiOrigin}/device`,
      `${apiOrigin}/authorize?site=${site}&redirect_uri=${encodeURIComponent(`${siteOrigin(site)}/_ds/callback`)}&state=s&code_challenge=${"a".repeat(43)}&code_challenge_method=S256`,
    ];
    for (const url of pages) {
      // /login and /signup as a visitor; /device and /authorize signed in.
      const signedIn = !/\/(login|signup)$/.test(url);
      const res = await (signedIn ? ana.browser : new Browser()).request(url);
      expect([200, 403], url).toContain(res.status);
      expect(res.header("content-security-policy"), url).toContain(
        "frame-ancestors 'none'",
      );
      expect(res.header("x-frame-options"), url).toBe("DENY");
    }
  });

  test("M2-ACCT-014 an off-site next never leaves the API host", async () => {
    for (const next of ["//evil.example/x", "https://evil.example/"]) {
      const browser = new Browser();
      const login = await browser.request(
        `${apiOrigin}/login?next=${encodeURIComponent(next)}`,
      );
      const hidden = formFields(login.text, 'action="/login"');
      const res = await passwordSignIn(
        browser,
        ana.email,
        ana.password,
        hidden.next ?? next,
      );
      expect(res.first.status).toBe(302);
      const target = new URL(res.first.header("location")!, apiOrigin);
      expect(target.origin).toBe(apiOrigin);
    }
  });
});

describe.runIf(mailpitUrl !== undefined)("email (M2-ACCT-007, 008)", () => {
  describeProfile("default", "with Mailpit", () => {
    test("M2-ACCT-007 a sign-up gets one verification email whose link verifies the email once", async () => {
      const cid = await signUp("Mia", { verified: false, publisher: false });
      const messages = await waitForMessages(cid.email);
      expect(messages).toHaveLength(1);
      const link = await linkIn(messages[0]!.ID);
      const browser = new Browser();
      const first = await browser.go(link);
      expect(first.last.status).toBe(200);
      expect(first.last.url).toContain("/verify-email");
      expect(
        (await api("GET", "/me", { token: cid.token })).body.emailVerified,
      ).toBe(true);
      const again = await browser.go(link);
      expect(again.last.url).toContain("/verify-email");
      expect(
        (await api("GET", "/me", { token: cid.token })).body.emailVerified,
      ).toBe(true);
      expect(await messagesTo(cid.email)).toHaveLength(1);
    });

    test("M2-ACCT-008 a reset email goes only to a user; its link sets a new password once and ends the old one", async () => {
      const ana = await signUp("Rae");
      const unknown = `${uniqueName("nobody")}@example.com`;
      const browser = new Browser();
      const forAna = await browser.postForm(
        "/reset-password",
        { email: ana.email },
        { follow: false },
      );
      const forUnknown = await browser.postForm(
        "/reset-password",
        { email: unknown },
        { follow: false },
      );
      expect(forAna.first.status).toBe(forUnknown.first.status);
      expect(forAna.first.text).toBe(forUnknown.first.text);
      // The sign-up sent a verification email first; count reset emails only.
      const resets = async () =>
        (await waitForMessages(ana.email, 2)).filter((m) =>
          /password/i.test(m.Subject),
        );
      const messages = await resets();
      expect(messages).toHaveLength(1);
      expect(await messagesTo(unknown)).toHaveLength(0);

      const form = await browser.go(await linkIn(messages[0]!.ID));
      expect(form.last.status).toBe(200);
      const fields = formFields(form.last.text, 'name="token"');
      const newPassword = "rae-new-password-1";
      const set = await browser.postForm(
        "/reset-password",
        { ...fields, password: newPassword },
        { follow: false },
      );
      expect(set.first.status).toBe(200);
      const reused = await browser.postForm(
        "/reset-password",
        { ...fields, password: "another-password-2" },
        { follow: false },
      );
      expect(reused.first.status).toBe(400);
      expect(
        (await passwordSignIn(new Browser(), ana.email, ana.password)).first
          .status,
      ).toBe(401);
      expect(
        (await passwordSignIn(new Browser(), ana.email, newPassword)).first
          .status,
      ).toBe(302);
    });
  });
});

describeProfile("default", "tokens (M2-TOKEN)", () => {
  let ana: Person;
  let ben: Person;
  let site: string;
  let anaSiteToken: string;

  beforeAll(async () => {
    ({ ana, ben } = await cast());
    site = await liveSite(ana, "private");
    anaSiteToken = await siteToken(ana, site);
  });

  test("M2-TOKEN-001 POST /tokens returns a personal token once; GET /tokens lists it without the token", async () => {
    const created = await api("POST", "/tokens", {
      token: ana.token,
      body: { label: "ci" },
    });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(/^ds_pat_[A-Za-z0-9_-]{43}$/);
    expect(
      (await api("GET", "/me", { token: created.body.token })).status,
    ).toBe(200);
    const list = await api("GET", "/tokens", { token: ana.token });
    const entry = list.body.tokens.find(
      (t: { id: string }) => t.id === created.body.id,
    );
    expect(entry).toMatchObject({ kind: "pat", label: "ci" });
    expect(JSON.stringify(list.body)).not.toContain(created.body.token);
  });

  test("M2-TOKEN-002 deleting a token by id ends it", async () => {
    const created = await api("POST", "/tokens", {
      token: ana.token,
      body: { label: "x" },
    });
    const del = await api("DELETE", `/tokens/${created.body.id}`, {
      token: ana.token,
    });
    expect(del.status).toBe(204);
    const after = await api("GET", "/me", { token: created.body.token });
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("unauthenticated");
  });

  test("M2-TOKEN-003 DELETE /tokens/current ends only the calling token", async () => {
    const y = (
      await api("POST", "/tokens", { token: ana.token, body: { label: "y" } })
    ).body.token as string;
    expect((await api("DELETE", "/tokens/current", { token: y })).status).toBe(
      204,
    );
    expect((await api("GET", "/me", { token: y })).status).toBe(401);
    expect((await api("GET", "/me", { token: ana.token })).status).toBe(200);
  });

  test("M2-TOKEN-004 another user's token id is not found and keeps working", async () => {
    const created = await api("POST", "/tokens", {
      token: ana.token,
      body: { label: "ana" },
    });
    const del = await api("DELETE", `/tokens/${created.body.id}`, {
      token: ben.token,
    });
    expect(del.status).toBe(404);
    expect(del.body.error.code).toBe("token_not_found");
    expect(
      (await api("GET", "/me", { token: created.body.token })).status,
    ).toBe(200);
  });

  test("M2-TOKEN-005 the 51st account token is refused", async () => {
    const dee = await signUp("Tia");
    const existing = (await api("GET", "/tokens", { token: dee.token })).body
      .tokens.length as number;
    for (let i = existing; i < 50; i++) {
      const res = await api("POST", "/tokens", {
        token: dee.token,
        body: { label: `t${i}` },
      });
      expect(res.status).toBe(201);
    }
    const over = await api("POST", "/tokens", {
      token: dee.token,
      body: { label: "one too many" },
    });
    expect(over.status).toBe(403);
    expect(over.body.error.code).toBe("token_limit_reached");
  });

  test("M2-TOKEN-007 a site token is refused outside data, files and /me", async () => {
    for (const [method, path, body] of [
      ["GET", "/sites", undefined],
      ["POST", "/sites", { name: uniqueName("nope") }],
      ["GET", "/tokens", undefined],
      ["POST", `/sites/${site}/deploys`, { files: [] }],
    ] as const) {
      const res = await api(method, path, { token: anaSiteToken, body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error.code).toBe("token_not_allowed");
    }
  });

  test("M2-TOKEN-008 a site token on another site's data is site_not_found", async () => {
    const other = await liveSite(ana, "private");
    const res = await api("GET", `/sites/${other}/collections/x/documents`, {
      token: anaSiteToken,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("site_not_found");
  });

  test("M2-TOKEN-009 a site token with a changed last character answers 401 as in milestone 1", async () => {
    const last = anaSiteToken.at(-1) === "A" ? "B" : "A";
    const res = await api("GET", "/me", {
      token: `${anaSiteToken.slice(0, -1)}${last}`,
    });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("unauthenticated");
  });

  test("M2-TOKEN-010 a site token works on GET /me", async () => {
    const res = await api("GET", "/me", { token: anaSiteToken });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(ana.id);
  });
});
