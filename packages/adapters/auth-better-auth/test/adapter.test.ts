import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { createPostgresRegistry } from "@dropsite/adapter-db-postgres";
import type { Config } from "@dropsite/server";
import {
  createBetterAuthAdapter,
  type BetterAuthAdapter,
  type MailMessage,
} from "../src/index.js";

/**
 * Runs against DATABASE_URL_TEST, each adapter in its own schema migrated by
 * db-postgres. Required in CI.
 */
const url = process.env.DATABASE_URL_TEST;
if (!url && process.env.CI) {
  throw new Error("DATABASE_URL_TEST must be set in CI to run the auth tests.");
}

const API = "http://api.localhost:8080";
const pools: pg.Pool[] = [];
const schemas: string[] = [];

type TestConfig = Pick<
  Config,
  "apiOrigin" | "authSecret" | "signup" | "oauth" | "mail"
>;

async function setup(overrides: Partial<TestConfig> = {}): Promise<{
  auth: BetterAuthAdapter;
  mail: MailMessage[];
  query: (sql: string) => Promise<Record<string, unknown>[]>;
}> {
  const schema = `a_${randomBytes(6).toString("hex")}`;
  schemas.push(schema);
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const registry = createPostgresRegistry({
    connectionString: url,
    poolConfig: { options: `-c search_path=${schema}` },
  });
  await registry.migrate();
  await registry.close();
  const pool = new pg.Pool({
    connectionString: url,
    options: `-c search_path=${schema}`,
    max: 4,
  });
  pools.push(pool);
  const mail: MailMessage[] = [];
  const config: TestConfig = {
    apiOrigin: API,
    authSecret: "fedcba9876543210fedcba9876543210-auth",
    signup: "open",
    oauth: { github: null, google: null },
    mail: { smtpUrl: "smtp://mail.invalid:25", from: "dropsite@example.com" },
    ...overrides,
  };
  const auth = createBetterAuthAdapter({
    pool,
    config,
    mailer: config.mail
      ? {
          async send(message) {
            mail.push(message);
          },
        }
      : undefined,
  });
  return {
    auth,
    mail,
    query: async (sql) => (await pool.query(sql)).rows,
  };
}

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  if (!url || schemas.length === 0) return;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  for (const schema of schemas)
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function post(path: string, body: unknown, cookie?: string): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: API,
  };
  if (cookie) headers.cookie = cookie;
  return new Request(`${API}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

/** `name=value` pairs of every cookie set by a response, joined for a Cookie header. */
function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

function sessionSetCookie(res: Response): string | undefined {
  return res.headers
    .getSetCookie()
    .find((c) => /^(__Host-)?ds_session=/.test(c));
}

const describeDb = url ? describe : describe.skip;

describeDb("auth-better-auth", () => {
  test("users: create, find, list, and unique emails", async () => {
    const { auth } = await setup();
    const created = await auth.createUser({
      id: "usr_ana",
      name: "Ana",
      email: "Ana@Example.com",
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    expect(created).toEqual({
      kind: "created",
      user: {
        id: "usr_ana",
        name: "Ana",
        email: "ana@example.com",
        image: null,
        emailVerified: true,
        canPublish: true,
      },
    });
    expect(
      await auth.createUser({
        name: "Other",
        email: "ANA@example.com",
        emailVerified: false,
        canPublish: false,
        createdAt: new Date().toISOString(),
      }),
    ).toEqual({ kind: "email_taken" });
    expect(await auth.findUserByEmail("ana@EXAMPLE.com")).toMatchObject({
      id: "usr_ana",
    });
    expect(await auth.getUser("usr_ana")).toMatchObject({ name: "Ana" });
    expect(await auth.getUser("usr_nobody")).toBeNull();
    expect((await auth.listUsers()).map((u) => u.id)).toEqual(["usr_ana"]);
    await auth.updateUser("usr_ana", {
      canPublish: false,
      emailVerified: false,
    });
    expect(await auth.getUser("usr_ana")).toMatchObject({
      canPublish: false,
      emailVerified: false,
    });
  });

  test("M2-ACCT-001 signing up creates an unverified user who may not publish", async () => {
    const { auth } = await setup();
    const res = await auth.handle(
      post("/auth/sign-up/email", {
        name: "Cid",
        email: "cid@example.com",
        password: "0123456789",
      }),
    );
    expect(res?.status).toBe(200);
    const cid = await auth.findUserByEmail("cid@example.com");
    expect(cid).toMatchObject({ emailVerified: false, canPublish: false });
    expect(cid!.id).toMatch(/^usr_/);
  });

  test("M2-ACCT-002 with sign-up closed, the adapter creates no user", async () => {
    const { auth } = await setup({ signup: "closed" });
    const res = await auth.handle(
      post("/auth/sign-up/email", {
        name: "Cid",
        email: "cid@example.com",
        password: "0123456789",
      }),
    );
    expect(res!.ok).toBe(false);
    expect(await auth.findUserByEmail("cid@example.com")).toBeNull();
  });

  test("M2-ACCT-003 a wrong password and an unknown email get the same status", async () => {
    const { auth } = await setup();
    await auth.createUser({
      name: "Ana",
      email: "ana@example.com",
      password: "ana-password-123",
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    const wrong = await auth.handle(
      post("/auth/sign-in/email", {
        email: "ana@example.com",
        password: "not-it-at-all",
      }),
    );
    const unknown = await auth.handle(
      post("/auth/sign-in/email", {
        email: "nobody@example.com",
        password: "not-it-at-all",
      }),
    );
    expect(wrong!.status).toBe(unknown!.status);
    expect(wrong!.ok).toBe(false);
    expect(sessionSetCookie(wrong!)).toBeUndefined();
    expect(sessionSetCookie(unknown!)).toBeUndefined();
  });

  test("M2-ACCT-005 the session cookie is named ds_session, HttpOnly, SameSite=Lax, Path=/, host-only", async () => {
    const { auth } = await setup();
    await auth.createUser({
      name: "Ana",
      email: "ana@example.com",
      password: "ana-password-123",
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    const res = (await auth.handle(
      post("/auth/sign-in/email", {
        email: "ana@example.com",
        password: "ana-password-123",
      }),
    ))!;
    expect(res.status).toBe(200);
    const cookie = sessionSetCookie(res)!;
    expect(cookie).toMatch(/^ds_session=/);
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Lax/i);
    expect(cookie).toMatch(/;\s*Path=\//i);
    expect(cookie).not.toMatch(/;\s*Domain=/i);

    const request = new Request(`${API}/`, {
      headers: { cookie: cookieHeader(res) },
    });
    expect(await auth.getSessionUser(request)).toMatchObject({
      email: "ana@example.com",
    });
    const cleared = await auth.signOut(request);
    expect(cleared.getSetCookie().some((c) => /^ds_session=;/.test(c))).toBe(
      true,
    );
    expect(await auth.getSessionUser(request)).toBeNull();
  });

  test("M2-ACCT-005 over HTTPS the session cookie is __Host-ds_session and Secure", async () => {
    const { auth } = await setup({ apiOrigin: "https://api.example.com" });
    await auth.createUser({
      name: "Ana",
      email: "ana@example.com",
      password: "ana-password-123",
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    const res = (await auth.handle(
      new Request("https://api.example.com/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://api.example.com",
        },
        body: JSON.stringify({
          email: "ana@example.com",
          password: "ana-password-123",
        }),
      }),
    ))!;
    const cookie = sessionSetCookie(res)!;
    expect(cookie).toMatch(/^__Host-ds_session=/);
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).not.toMatch(/;\s*Domain=/i);
  });

  test("M2-ACCT-007 signing up sends one verification email whose link verifies the email", async () => {
    const { auth, mail } = await setup();
    await auth.handle(
      post("/auth/sign-up/email", {
        name: "Cid",
        email: "cid@example.com",
        password: "0123456789",
        callbackURL: `${API}/verify-email`,
      }),
    );
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toBe("cid@example.com");
    const link = /https?:\/\/\S+/.exec(mail[0]!.text)![0];
    const first = (await auth.handle(new Request(link)))!;
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toMatch(/\/verify-email/);
    expect(first.headers.get("location")).not.toMatch(/error=/);
    expect(await auth.findUserByEmail("cid@example.com")).toMatchObject({
      emailVerified: true,
    });
    const again = (await auth.handle(new Request(link)))!;
    expect(again.status).toBe(302);
    expect(await auth.findUserByEmail("cid@example.com")).toMatchObject({
      emailVerified: true,
    });
  });

  test("M2-ACCT-008 a reset link is sent only to a user, sets a new password once, and ends the old one", async () => {
    const { auth, mail } = await setup();
    await auth.createUser({
      name: "Ana",
      email: "ana@example.com",
      password: "old-password-123",
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    const known = (await auth.handle(
      post("/auth/request-password-reset", {
        email: "ana@example.com",
        redirectTo: `${API}/reset-password`,
      }),
    ))!;
    const unknown = (await auth.handle(
      post("/auth/request-password-reset", {
        email: "nobody@example.com",
        redirectTo: `${API}/reset-password`,
      }),
    ))!;
    expect(known.status).toBe(unknown.status);
    expect(mail.map((m) => m.to)).toEqual(["ana@example.com"]);
    const link = /https?:\/\/\S+/.exec(mail[0]!.text)![0];
    const landing = (await auth.handle(new Request(link)))!;
    expect(landing.status).toBe(302);
    const token = new URL(landing.headers.get("location")!).searchParams.get(
      "token",
    )!;
    expect(token).toBeTruthy();
    const reset = (await auth.handle(
      post("/auth/reset-password", { newPassword: "new-password-123", token }),
    ))!;
    expect(reset.status).toBe(200);
    const reuse = (await auth.handle(
      post("/auth/reset-password", { newPassword: "other-password-1", token }),
    ))!;
    expect(reuse.ok).toBe(false);
    const oldSignIn = (await auth.handle(
      post("/auth/sign-in/email", {
        email: "ana@example.com",
        password: "old-password-123",
      }),
    ))!;
    expect(oldSignIn.ok).toBe(false);
    const newSignIn = (await auth.handle(
      post("/auth/sign-in/email", {
        email: "ana@example.com",
        password: "new-password-123",
      }),
    ))!;
    expect(newSignIn.status).toBe(200);
  });

  test("M2-ACCT-009 a user created without a password can sign in after one is set, and setting it ends sessions", async () => {
    const { auth } = await setup();
    const created = await auth.createUser({
      name: "Dee",
      email: "dee@example.com",
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    if (created.kind !== "created") throw new Error("not created");
    const before = (await auth.handle(
      post("/auth/sign-in/email", {
        email: "dee@example.com",
        password: "dee-password-123",
      }),
    ))!;
    expect(before.ok).toBe(false);
    await auth.updateUser(created.user.id, { password: "dee-password-123" });
    const after = (await auth.handle(
      post("/auth/sign-in/email", {
        email: "dee@example.com",
        password: "dee-password-123",
      }),
    ))!;
    expect(after.status).toBe(200);
    const request = new Request(`${API}/`, {
      headers: { cookie: cookieHeader(after) },
    });
    expect(await auth.getSessionUser(request)).not.toBeNull();
    await auth.updateUser(created.user.id, { password: "another-pass-123" });
    expect(await auth.getSessionUser(request)).toBeNull();
  });

  test("M2-ACCT-016 no column of any auth table contains the password", async () => {
    const { auth, query } = await setup();
    const password = `pw-${randomBytes(12).toString("hex")}`;
    await auth.createUser({
      name: "Ana",
      email: "ana@example.com",
      password,
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    let scanned = 0;
    for (const table of [
      "users",
      "auth_accounts",
      "auth_sessions",
      "auth_verifications",
    ]) {
      for (const row of await query(`SELECT * FROM ${table}`)) {
        scanned++;
        for (const value of Object.values(row))
          expect(String(value)).not.toContain(password);
      }
    }
    expect(scanned).toBeGreaterThan(1);
  });

  describe("M2-ACCT-015 GitHub sign-in links only a verified email", () => {
    async function githubSignIn(
      auth: BetterAuthAdapter,
      email: string,
      verified: boolean,
    ): Promise<Response> {
      const started = (await auth.handle(
        post("/auth/sign-in/social", {
          provider: "github",
          callbackURL: `${API}/`,
        }),
      ))!;
      const { url: authorizeUrl } = (await started.json()) as { url: string };
      const state = new URL(authorizeUrl).searchParams.get("state")!;
      const realFetch = globalThis.fetch;
      vi.stubGlobal(
        "fetch",
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const target = String(input instanceof Request ? input.url : input);
          if (target.startsWith("https://github.com/login/oauth/access_token"))
            return Response.json({
              access_token: "gho_fake",
              token_type: "bearer",
              scope: "read:user,user:email",
            });
          if (target === "https://api.github.com/user")
            return Response.json({
              id: 4242,
              login: "ana-gh",
              name: "Ana on GitHub",
              email,
              avatar_url: "https://avatars.example/ana.png",
            });
          if (target === "https://api.github.com/user/emails")
            return Response.json([
              { email, primary: true, verified, visibility: "public" },
            ]);
          return realFetch(input, init);
        },
      );
      return (await auth.handle(
        new Request(
          `${API}/auth/callback/github?code=fake-code&state=${state}`,
          {
            headers: { cookie: cookieHeader(started) },
          },
        ),
      ))!;
    }

    const github = {
      github: { clientId: "gh-client", clientSecret: "gh-secret" },
      google: null,
    };

    test("a verified provider email signs in as the existing user", async () => {
      const { auth } = await setup({ oauth: github });
      await auth.createUser({
        id: "usr_ana",
        name: "Ana",
        email: "ana@example.com",
        emailVerified: true,
        canPublish: true,
        createdAt: new Date().toISOString(),
      });
      const res = await githubSignIn(auth, "ana@example.com", true);
      expect(res.status).toBe(302);
      const request = new Request(`${API}/`, {
        headers: { cookie: cookieHeader(res) },
      });
      expect(await auth.getSessionUser(request)).toMatchObject({
        id: "usr_ana",
      });
    });

    test("an unverified provider email does not sign in as the existing user", async () => {
      const { auth } = await setup({ oauth: github });
      await auth.createUser({
        id: "usr_ana",
        name: "Ana",
        email: "ana@example.com",
        emailVerified: true,
        canPublish: true,
        createdAt: new Date().toISOString(),
      });
      const res = await githubSignIn(auth, "ana@example.com", false);
      const request = new Request(`${API}/`, {
        headers: { cookie: cookieHeader(res) },
      });
      const user = await auth.getSessionUser(request);
      expect(user?.id).not.toBe("usr_ana");
    });
  });
});
