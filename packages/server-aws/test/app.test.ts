// The API as Lambda runs it, with in-memory stores for S3 and the
// KeyValueStore and a real database, connected as `dropsite_app`.
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createBetterAuthAdapter,
  type BetterAuthAdapter,
} from "@dropsite/adapter-auth-better-auth";
import {
  createPostgresRegistry,
  setupAppRole,
} from "@dropsite/adapter-db-postgres";
import type { EdgeStore, ObjectStore } from "@dropsite/adapter-storage-s3";
import { generateAccessToken, hashToken, silentLogger } from "@dropsite/server";
import { createAwsApp, withSecrets, type AwsApp } from "../src/index.js";
import { lazyApp } from "../src/start.js";

const url = process.env.DATABASE_URL_TEST;
if (!url && process.env.CI) {
  throw new Error("DATABASE_URL_TEST must be set in CI.");
}

const ORIGIN_SECRET = "origin-secret-0123456789";
// The same password as db-postgres's tests: the role is shared by the server.
const APP_PASSWORD = "dropsite-test-app-password";

function memoryStores() {
  const objects = new Map<string, string>();
  const entries = new Map<string, string>();
  const bucket: ObjectStore = {
    presignPut: async (key) => ({
      url: `https://bucket.example.com/${key}`,
      headers: {},
    }),
    head: async (key) => {
      const body = objects.get(key);
      return body === undefined
        ? null
        : {
            size: body.length,
            sha256: createHash("sha256").update(body).digest("hex"),
          };
    },
    list: async (prefix) =>
      [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, body]) => ({ key, size: body.length })),
    copy: async (from, to) => void objects.set(to, objects.get(from)!),
    put: async (key, body) =>
      void objects.set(key, Buffer.from(body).toString("utf8")),
    get: async (key) =>
      objects.has(key) ? new Response(objects.get(key)!).body : null,
    delete: async (keys) => keys.forEach((key) => objects.delete(key)),
  };
  const edge: EdgeStore = {
    get: async (key) => entries.get(key) ?? null,
    put: async (key, value) => void entries.set(key, value),
    delete: async (key) => void entries.delete(key),
    keys: async () => [...entries.keys()],
  };
  return { bucket, edge, objects, entries };
}

const env = (databaseUrl: string) => ({
  DATABASE_URL: databaseUrl,
  DROPSITE_API_ORIGIN: "https://api.example.com",
  DROPSITE_APPS_DOMAIN: "apps.example.com",
  DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef-test-secret",
  DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth-secret",
  DROPSITE_ORIGIN_SECRET: ORIGIN_SECRET,
});

/** A request as CloudFront forwards it to the function URL. */
const forwarded = (
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
) =>
  new Request(`https://abc.lambda-url.us-east-1.on.aws${path}`, {
    ...init,
    headers: {
      "x-dropsite-origin-secret": ORIGIN_SECRET,
      "x-dropsite-client-ip": "203.0.113.7",
      ...init.headers,
    },
  });

describe("settings", () => {
  test("secrets under the prefix are read by their last name, over all pages", async () => {
    const pages = [
      {
        Parameters: [{ Name: "/dropsite/DATABASE_URL", Value: "postgres://x" }],
        NextToken: "more",
      },
      { Parameters: [{ Name: "/dropsite/DROPSITE_AUTH_SECRET", Value: "s" }] },
    ];
    const read = await withSecrets(
      { DROPSITE_SSM_PREFIX: "/dropsite/", OTHER: "1" },
      { send: async () => pages.shift() } as never,
    );
    expect(read).toMatchObject({
      DATABASE_URL: "postgres://x",
      DROPSITE_AUTH_SECRET: "s",
      OTHER: "1",
    });
  });
});

describe("a start that fails", () => {
  test("is answered 503, not success, and tried again", async () => {
    let attempts = 0;
    const lambda = lazyApp(async () => {
      if (attempts++ === 0) throw new Error("DATABASE_URL is not set.");
      return {
        fetch: async () => new Response("ok"),
      } as unknown as AwsApp;
    }, silentLogger);
    const failed = await lambda.fetch(forwarded("/v1/me"));
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({
      error: { code: "service_unavailable" },
    });
    expect((await lambda.fetch(forwarded("/v1/me"))).status).toBe(200);
  });
});

describe("a database that is not there", () => {
  let app: AwsApp;
  beforeAll(() => {
    const { bucket, edge } = memoryStores();
    app = createAwsApp({
      env: env("postgres://nobody:none@127.0.0.1:1/none"),
      objects: bucket,
      edge,
      logger: silentLogger,
    });
  });
  afterAll(() => app.close());

  test("M3-API-001 a request without the origin secret is 403", async () => {
    const direct = new Request(
      "https://abc.lambda-url.us-east-1.on.aws/healthz",
    );
    expect((await app.fetch(direct)).status).toBe(403);
    const wrong = forwarded("/healthz", {
      headers: { "x-dropsite-origin-secret": "guess" },
    });
    expect((await app.fetch(wrong)).status).toBe(403);
  });

  test("health and a missing token are answered without the database; the rest is unavailable", async () => {
    expect((await app.fetch(forwarded("/healthz"))).status).toBe(200);
    expect((await app.fetch(forwarded("/v1/me"))).status).toBe(401);
    const res = await app.fetch(
      forwarded("/v1/me", {
        headers: { authorization: `Bearer ${generateAccessToken()}` },
      }),
    );
    expect(res.status).toBe(503);
  });
});

describe.skipIf(!url)("a deploy through the API as Lambda runs it", () => {
  const name = `m3_aws_${randomBytes(6).toString("hex")}`;
  const stores = memoryStores();
  const token = generateAccessToken();
  let app: AwsApp;

  const admin = async (statement: string) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(statement).finally(() => client.end());
  };

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${name}`);
    const owner = new URL(url!);
    owner.pathname = `/${name}`;
    const registry = createPostgresRegistry({
      connectionString: owner.toString(),
    });
    await registry.migrate();
    await setupAppRole({
      connectionString: owner.toString(),
      password: APP_PASSWORD,
    });
    const pool = new pg.Pool({ connectionString: owner.toString() });
    const auth: BetterAuthAdapter = createBetterAuthAdapter({
      pool,
      config: {
        apiOrigin: "https://api.example.com",
        authSecret: "x".repeat(40),
        signup: "closed",
        oauth: { github: null, google: null },
        mail: null,
      },
    });
    const createdAt = new Date().toISOString();
    await auth.createUser({
      id: "usr_ana",
      name: "Ana",
      email: "ana@example.com",
      emailVerified: true,
      canPublish: true,
      createdAt,
    });
    await registry.createAccessToken({
      id: "tok_ana",
      userId: "usr_ana",
      tokenHash: hashToken(token),
      label: null,
      createdAt,
    });
    await pool.end();
    await registry.close();

    const appUrl = new URL(owner);
    appUrl.username = "dropsite_app";
    appUrl.password = APP_PASSWORD;
    app = createAwsApp({
      env: env(appUrl.toString()),
      objects: stores.bucket,
      edge: stores.edge,
      logger: silentLogger,
    });
  });

  afterAll(async () => {
    await app?.close();
    await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  const call = async (method: string, path: string, body?: unknown) =>
    app.fetch(
      forwarded(path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  test("claim, upload, finalize and the edge serves the new version", async () => {
    expect((await call("POST", "/v1/sites", { name: "my-site" })).status).toBe(
      201,
    );
    const content = "<h1>hi</h1>";
    const hash = createHash("sha256").update(content).digest("hex");
    const created = await call("POST", "/v1/sites/my-site/deploys", {
      files: [{ path: "index.html", hash, size: content.length }],
    });
    expect(created.status).toBe(201);
    const deploy = (await created.json()) as {
      id: string;
      uploads: { url: string }[];
    };
    // The client PUTs to the presigned URL: the object lands in staging.
    for (const upload of deploy.uploads)
      stores.objects.set(new URL(upload.url).pathname.slice(1), content);
    const done = await call(
      "POST",
      `/v1/sites/my-site/deploys/${deploy.id}/finalize`,
    );
    expect(done.status).toBe(200);
    expect(JSON.parse(stores.entries.get("my-site")!)).toMatchObject({
      v: deploy.id,
      pub: false,
    });
    expect(stores.objects.get(`sites/my-site/${deploy.id}/index.html`)).toBe(
      content,
    );
    expect(await app.maintenance()).toEqual({
      pendingFiles: 0,
      deviceCodes: 0,
    });
  });
});
