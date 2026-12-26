import { beforeEach, describe, expect, test } from "vitest";
import { generateAccessToken, hashToken } from "../src/tokens.js";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

const ORIGIN = "http://api.localhost:8080";

function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

function cookiesOf(res: Response): string[] {
  return res.headers.getSetCookie();
}

/** `name=value` of the session cookie in a Set-Cookie list. */
function sessionCookie(res: Response): string | undefined {
  return cookiesOf(res)
    .find((c) => c.startsWith("ds_session="))
    ?.split(";")[0];
}

describe("accounts and sign-in on the API host", () => {
  let t: TestApi;

  beforeEach(async () => {
    t = await testApi();
  });

  const post = (
    path: string,
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    t.app.request(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
        ...headers,
      },
      body: formBody(fields),
    });

  const signIn = (email: string, password: string, headers = {}) =>
    post("/login", { email, password, next: "/" }, headers);

  test("M2-ACCT-001 signing up creates an unverified non-publisher who is signed in", async () => {
    const res = await post("/signup", {
      name: "Cid",
      email: "Cid@Example.com",
      password: "0123456789",
      next: "/",
    });
    expect(res.status).toBe(302);
    const cookie = sessionCookie(res);
    expect(cookie).toBeDefined();
    const me = await t.app.request("/", { headers: { Cookie: cookie! } });
    expect(me.status).toBe(200);
    expect(await me.text()).toContain("cid@example.com");

    const cid = await t.auth.findUserByEmail("cid@example.com");
    expect(cid).toMatchObject({ emailVerified: false, canPublish: false });
    const token = generateAccessToken();
    await t.registry.createAccessToken({
      id: "tok_cid",
      userId: cid!.id,
      tokenHash: hashToken(token),
      label: null,
      createdAt: t.clock().toISOString(),
    });
    const body = await (await t.call("GET", "/v1/me", token)).json();
    expect(body).toMatchObject({ emailVerified: false, canPublish: false });
  });

  test("M2-ACCT-002 with sign-up closed there is no sign-up page or link", async () => {
    t = await testApi({ env: { DROPSITE_SIGNUP: "closed" } });
    expect((await t.app.request("/signup")).status).toBe(404);
    expect(await (await t.app.request("/login")).text()).not.toContain(
      "/signup",
    );
    const res = await post("/signup", {
      name: "Cid",
      email: "cid@example.com",
      password: "0123456789",
    });
    expect(res.status).toBe(404);
    expect(await t.auth.findUserByEmail("cid@example.com")).toBeNull();
  });

  test("M2-ACCT-003 a wrong password and an unknown email look the same", async () => {
    const wrong = await signIn("ana@example.com", "not-the-password");
    const unknown = await signIn("nobody@example.com", "not-the-password");
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(wrong.status);
    const message = "Email or password is incorrect.";
    expect(await wrong.text()).toContain(message);
    expect(await unknown.text()).toContain(message);
    expect(sessionCookie(wrong)).toBeUndefined();
    expect(sessionCookie(unknown)).toBeUndefined();
  });

  test("M2-ACCT-004 after 10 failed sign-ins for one email, the 11th answers 429", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await signIn("ana@example.com", "wrong-password", {
        "X-Forwarded-For": `10.0.0.${i}`,
      });
      expect(res.status).toBe(401);
    }
    const res = await signIn("ana@example.com", "ana-password-123", {
      "X-Forwarded-For": "10.0.1.1",
    });
    expect(res.status).toBe(429);
    expect(sessionCookie(res)).toBeUndefined();
  });

  test("M2-ACCT-004 successful sign-ins from one IP and for one email do not count", async () => {
    for (let i = 0; i < 12; i++) {
      const res = await signIn("ana@example.com", "ana-password-123", {
        "X-Forwarded-For": "10.7.7.7",
      });
      expect(res.status).toBe(302);
    }
    // Nine failures on top of twelve successes still leave room for one more.
    for (let i = 0; i < 9; i++)
      await signIn("ana@example.com", "wrong-password", {
        "X-Forwarded-For": "10.7.7.7",
      });
    const res = await signIn("ana@example.com", "ana-password-123", {
      "X-Forwarded-For": "10.7.7.7",
    });
    expect(res.status).toBe(302);
  });

  test("M2-ACCT-004 10 failed sign-ins from one IP limit that IP", async () => {
    for (let i = 0; i < 10; i++)
      await signIn(`user${i}@example.com`, "wrong-password", {
        "X-Forwarded-For": "10.9.9.9",
      });
    const res = await signIn("ana@example.com", "ana-password-123", {
      "X-Forwarded-For": "10.9.9.9",
    });
    expect(res.status).toBe(429);
  });

  test("M2-ACCT-005 the session cookie is HttpOnly, SameSite=Lax, Path=/ and host-only", async () => {
    const res = await signIn("ana@example.com", "ana-password-123");
    expect(res.status).toBe(302);
    const cookie = cookiesOf(res).find((c) => c.startsWith("ds_session="))!;
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Lax/i);
    expect(cookie).toMatch(/;\s*Path=\//i);
    expect(cookie).not.toMatch(/;\s*Domain=/i);
  });

  test("M2-ACCT-006 the platform session cookie does not authenticate /v1", async () => {
    const cookie = sessionCookie(
      await signIn("ana@example.com", "ana-password-123"),
    );
    const res = await t.app.request("/v1/me", { headers: { Cookie: cookie! } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorJson).error.code).toBe(
      "unauthenticated",
    );
  });

  test("M2-ACCT-010 a user who is not a publisher cannot claim until allowed", async () => {
    await t.auth.updateUser(t.ana.id, { canPublish: false });
    const denied = await t.call("POST", "/v1/sites", t.ana.token, {
      name: "cid-site",
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as ErrorJson).error.code).toBe(
      "publishing_not_allowed",
    );
    await t.auth.updateUser(t.ana.id, { canPublish: true });
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "cid-site" }))
        .status,
    ).toBe(201);
  });

  test("M2-ACCT-011 with DROPSITE_PUBLISHERS=all everyone may publish", async () => {
    t = await testApi({ env: { DROPSITE_PUBLISHERS: "all" } });
    await t.auth.updateUser(t.ana.id, { canPublish: false });
    const me = await (await t.call("GET", "/v1/me", t.ana.token)).json();
    expect(me).toMatchObject({ canPublish: true });
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "all-site" }))
        .status,
    ).toBe(201);
  });

  test("M2-ACCT-012 page forms posted from another origin answer 403 and change nothing", async () => {
    const cookie = sessionCookie(
      await signIn("ana@example.com", "ana-password-123"),
    )!;
    for (const origin of ["https://evil.example", ""]) {
      const headers: Record<string, string> = { Cookie: cookie };
      const init = {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          ...headers,
          ...(origin ? { Origin: origin } : {}),
        },
      };
      expect((await t.app.request("/logout", init)).status).toBe(403);
      expect(
        (
          await t.app.request("/login", {
            ...init,
            body: formBody({ email: "ana@example.com", password: "x" }),
          })
        ).status,
      ).toBe(403);
    }
    expect(t.auth.sessionsOf(t.ana.id)).toHaveLength(1);
  });

  test("M2-ACCT-013 platform pages cannot be framed", async () => {
    for (const path of ["/login", "/signup", "/reset-password"]) {
      const res = await t.app.request(path);
      expect(res.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(res.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  test("M2-ACCT-014 next never leaves the API host", async () => {
    for (const next of [
      "//evil.example/x",
      "https://evil.example/",
      "/\\evil.example",
      "/ok\r\nSet-Cookie: x=1",
    ]) {
      const res = await post("/login", {
        email: "ana@example.com",
        password: "ana-password-123",
        next,
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/");
    }
    const page = await t.app.request(
      `/login?next=${encodeURIComponent("//evil.example/x")}`,
    );
    expect(await page.text()).not.toContain("evil.example");
    const kept = await post("/login", {
      email: "ana@example.com",
      password: "ana-password-123",
      next: "/device?code=BCDF-GHJK",
    });
    expect(kept.headers.get("location")).toBe("/device?code=BCDF-GHJK");
  });

  test("signing out ends the session", async () => {
    const cookie = sessionCookie(
      await signIn("ana@example.com", "ana-password-123"),
    )!;
    const res = await post("/logout", {}, { Cookie: cookie });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login");
    expect(
      (await t.app.request("/", { headers: { Cookie: cookie } })).status,
    ).toBe(302);
  });
});
