import { beforeEach, describe, expect, test } from "vitest";
import { createApi } from "../src/api.js";
import type { Registry } from "../src/ports.js";
import {
  createMemoryAuth,
  createMemoryRegistry,
  createMemoryDatabase,
} from "../src/testing/index.js";
import {
  ACCESS_TOKEN_PATTERN,
  generateAccessToken,
  generateCliToken,
  hashToken,
} from "../src/tokens.js";
import { recordingStorage, testConfig, type ErrorJson } from "./helpers.js";

describe("personal access tokens", () => {
  let registry: Registry;
  let auth: ReturnType<typeof createMemoryAuth>;
  let anaToken: string;
  let app: ReturnType<typeof createApi>;

  beforeEach(async () => {
    registry = createMemoryRegistry();
    const config = testConfig();
    auth = createMemoryAuth(config);
    await auth.createUser({
      id: "usr_ana",
      name: "Ana",
      email: "ana@example.com",
      emailVerified: true,
      canPublish: true,
      createdAt: new Date().toISOString(),
    });
    anaToken = generateAccessToken();
    await registry.createAccessToken({
      id: "tok_ana",
      userId: "usr_ana",
      tokenHash: hashToken(anaToken),
      label: "laptop",
      createdAt: new Date().toISOString(),
    });
    app = createApi({
      config,
      auth,
      database: createMemoryDatabase(),
      registry,
      storage: recordingStorage(),
    });
  });

  const get = (path: string, token?: string) =>
    app.request(
      path,
      token === undefined
        ? {}
        : { headers: { Authorization: `Bearer ${token}` } },
    );

  test("generated tokens match the documented format", () => {
    for (let i = 0; i < 50; i++)
      expect(generateAccessToken()).toMatch(ACCESS_TOKEN_PATTERN);
  });

  test("M1-AUTH-001 no Authorization header answers 401 unauthenticated with WWW-Authenticate: Bearer", async () => {
    const res = await get("/v1/sites");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(((await res.json()) as ErrorJson).error.code).toBe(
      "unauthenticated",
    );
  });

  test("M1-AUTH-002 a token that was never issued gets the same answer as no token", async () => {
    const none = (await (await get("/v1/sites")).json()) as ErrorJson;
    const res = await get("/v1/me", generateAccessToken());
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    const body = (await res.json()) as ErrorJson;
    expect({ ...body.error, requestId: "" }).toEqual({
      ...none.error,
      requestId: "",
    });
  });

  test("malformed Authorization values are all 401 with the same message", async () => {
    const values = [
      "Bearer",
      "Bearer ",
      "Basic abc",
      `Token ${anaToken}`,
      "Bearer ds_pat_short",
      `Bearer ${anaToken}x`,
    ];
    const messages = new Set<string>();
    for (const value of values) {
      const res = await app.request("/v1/me", {
        headers: { Authorization: value },
      });
      expect(res.status, value).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
      messages.add(((await res.json()) as ErrorJson).error.message);
    }
    expect(messages.size).toBe(1);
  });

  test("M1-AUTH-003 a revoked token answers 401 unauthenticated", async () => {
    expect((await get("/v1/me", anaToken)).status).toBe(200);
    await registry.revokeAccessToken("tok_ana", { now: new Date() });
    const res = await get("/v1/me", anaToken);
    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorJson).error.code).toBe(
      "unauthenticated",
    );
  });

  test("M1-AUTH-004 GET /me returns the token's user", async () => {
    const res = await get("/v1/me", anaToken);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: "usr_ana",
      name: "Ana",
      email: "ana@example.com",
      image: null,
      emailVerified: true,
      canPublish: true,
    });
  });

  test("M1-AUTH-005 authenticated responses carry Cache-Control: no-store and X-Request-Id", async () => {
    const res = await get("/v1/me", anaToken);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
  });

  test("the upload endpoint does not ask for a bearer token", async () => {
    const res = await app.request("/v1/uploads/whatever", {
      method: "PUT",
      body: "x",
    });
    expect(res.status).not.toBe(401);
  });

  test("/healthz pings the registry", async () => {
    expect((await app.request("/healthz")).status).toBe(200);
    const down = createApi({
      config: testConfig(),
      auth,
      database: createMemoryDatabase(),
      registry: { ...registry, ping: () => Promise.reject(new Error("down")) },
      storage: recordingStorage(),
    });
    expect((await down.request("/healthz")).status).toBe(503);
  });
});

describe("CLI tokens", () => {
  test("M2-TOKEN-006 a CLI token works until 90 days pass without use", async () => {
    const registry = createMemoryRegistry();
    let now = new Date("2027-01-10T15:00:00.000Z").getTime();
    const clock = () => new Date(now);
    const day = 24 * 60 * 60 * 1000;
    const auth = createMemoryAuth(testConfig());
    await auth.createUser({
      id: "usr_ana",
      name: "Ana",
      email: "ana@example.com",
      emailVerified: true,
      canPublish: true,
      createdAt: clock().toISOString(),
    });
    const token = generateCliToken();
    await registry.createAccountToken({
      id: "tok_cli",
      userId: "usr_ana",
      tokenHash: hashToken(token),
      label: "dropsite CLI",
      kind: "cli",
      createdAt: clock().toISOString(),
      expiresAt: new Date(now + 90 * day).toISOString(),
    });
    const app = createApi({
      config: testConfig(),
      auth,
      database: createMemoryDatabase(),
      registry,
      storage: recordingStorage(),
      clock,
    });
    const me = () =>
      app.request("/v1/me", { headers: { Authorization: `Bearer ${token}` } });
    now += 89 * day;
    expect((await me()).status).toBe(200);
    now += 89 * day;
    expect((await me()).status).toBe(200);
    now += 91 * day;
    const res = await me();
    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorJson).error.code).toBe(
      "unauthenticated",
    );
  });
});
