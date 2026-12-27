import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, test } from "vitest";
import { describeRegistryContract } from "@dropsite/server/testing";
import {
  MIGRATIONS,
  createPostgresRegistry,
  type PostgresRegistry,
} from "../src/index.js";

/**
 * Runs against the database in DATABASE_URL_TEST, each registry in its own
 * schema. In CI the variable is required, so the tests cannot be skipped
 * by accident.
 */
const url = process.env.DATABASE_URL_TEST;
if (!url && process.env.CI) {
  throw new Error(
    "DATABASE_URL_TEST must be set in CI to run the db-postgres tests.",
  );
}

const opened: PostgresRegistry[] = [];
const schemas: string[] = [];
const schemaOf = new Map<unknown, string>();

/** Adds a user row: users live in the Auth adapter, but share this table. */
async function seedUser(
  schema: string,
  user: { id: string; name: string; email: string },
): Promise<void> {
  const client = new pg.Client({
    connectionString: url,
    options: `-c search_path=${schema}`,
  });
  await client.connect();
  await client.query(
    "INSERT INTO users (id, email, name, created_at) VALUES ($1, $2, $3, now())",
    [user.id, user.email, user.name],
  );
  await client.end();
}

async function freshRegistry(): Promise<{
  registry: PostgresRegistry;
  schema: string;
}> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  schemas.push(schema);
  const registry = createPostgresRegistry({
    connectionString: url,
    poolConfig: {
      options: `-c search_path=${schema}`,
      max: 12,
      idleTimeoutMillis: 1000,
    },
  });
  await registry.migrate();
  opened.push(registry);
  schemaOf.set(registry, schema);
  return { registry, schema };
}

afterAll(async () => {
  await Promise.all(opened.map((r) => r.close()));
  if (!url || schemas.length === 0) return;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  for (const schema of schemas)
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

if (url) {
  describeRegistryContract(
    "db-postgres",
    async () => {
      // One per test: give back the last one's connections.
      await opened.pop()?.close();
      return (await freshRegistry()).registry;
    },
    (registry, user) => seedUser(schemaOf.get(registry)!, user),
  );

  describe("db-postgres", () => {
    test("migrations are idempotent and safe to run concurrently", async () => {
      const { registry, schema } = await freshRegistry();
      const others = Array.from({ length: 3 }, () =>
        createPostgresRegistry({
          connectionString: url,
          poolConfig: { options: `-c search_path=${schema}` },
        }),
      );
      opened.push(...others);
      await Promise.all([
        registry.migrate(),
        ...others.map((r) => r.migrate()),
      ]);
      const client = new pg.Client({
        connectionString: url,
        options: `-c search_path=${schema}`,
      });
      await client.connect();
      const { rows } = await client.query(
        "SELECT version FROM schema_migrations ORDER BY version",
      );
      await client.end();
      expect(rows.map((r) => r.version)).toEqual(
        MIGRATIONS.map((m) => m.version),
      );
    });

    test("listSiteVisibilities lists live sites with their visibility", async () => {
      const { registry, schema } = await freshRegistry();
      await seedUser(schema, {
        id: "usr_ana",
        name: "Ana",
        email: "ana@example.com",
      });
      const now = new Date();
      for (const [name, visibility] of [
        ["b-site", "private"],
        ["a-site", "public"],
        ["gone-site", "public"],
      ] as const)
        await registry.claimSite(name, "usr_ana", {
          now,
          maxSites: 20,
          visibility,
        });
      await registry.deleteSite("gone-site", { now, cooldownUntil: now });
      expect(await registry.listSiteVisibilities()).toEqual([
        { id: expect.any(String), name: "a-site", visibility: "public" },
        { id: expect.any(String), name: "b-site", visibility: "private" },
      ]);
    });

    test("M1-AUTH-006 the registry stores no column that equals the token", async () => {
      const { registry, schema } = await freshRegistry();
      const token = `ds_pat_${randomBytes(32).toString("base64url")}`;
      await seedUser(schema, {
        id: "usr_ana",
        name: "Ana",
        email: "ana@example.com",
      });
      await registry.createAccessToken({
        id: "tok_1",
        userId: "usr_ana",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        label: "laptop",
        createdAt: new Date().toISOString(),
      });
      await registry.findAccessToken(
        createHash("sha256").update(token).digest("hex"),
        { now: new Date(), cliIdleDays: 90 },
      );

      const client = new pg.Client({
        connectionString: url,
        options: `-c search_path=${schema}`,
      });
      await client.connect();
      const tables = await client.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
        [schema],
      );
      let scanned = 0;
      for (const { table_name } of tables.rows) {
        const { rows } = await client.query(`SELECT * FROM ${table_name}`);
        for (const row of rows) {
          scanned++;
          for (const value of Object.values(row)) {
            expect(String(value)).not.toContain(token);
            expect(String(value)).not.toContain(token.slice("ds_pat_".length));
          }
        }
      }
      await client.end();
      expect(scanned).toBeGreaterThan(0);
    });

    test("migration 2 keeps milestone 1 users, tokens and sites working", async () => {
      const schema = `t_${randomBytes(6).toString("hex")}`;
      schemas.push(schema);
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path = ${schema}`);
      await client.query(
        "CREATE TABLE schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      await client.query(MIGRATIONS[0]!.sql);
      await client.query(
        "INSERT INTO schema_migrations (version, name) VALUES (1, 'registry')",
      );
      const tokenHash = createHash("sha256").update("old-token").digest("hex");
      await client.query(
        "INSERT INTO users (id, email, name, created_at) VALUES ('usr_old', 'old@example.com', 'Old', now())",
      );
      await client.query(
        "INSERT INTO access_tokens (id, user_id, token_hash, created_at) VALUES ('tok_old', 'usr_old', $1, now())",
        [tokenHash],
      );
      await client.query(
        "INSERT INTO sites (name, owner_id, visibility, created_at) VALUES ('old-site', 'usr_old', 'public', now())",
      );
      await client.end();

      const registry = createPostgresRegistry({
        connectionString: url,
        poolConfig: { options: `-c search_path=${schema}` },
      });
      opened.push(registry);
      await registry.migrate();
      const site = await registry.getSite("old-site");
      expect(site).toMatchObject({ name: "old-site", visibility: "public" });
      expect(site?.id).toMatch(/^site_[0-9a-f]{32}$/);
      const token = await registry.findAccessToken(tokenHash, {
        now: new Date(),
        cliIdleDays: 90,
      });
      expect(token).toMatchObject({
        id: "tok_old",
        kind: "pat",
        expiresAt: null,
      });
      const client2 = new pg.Client({
        connectionString: url,
        options: `-c search_path=${schema}`,
      });
      await client2.connect();
      const { rows } = await client2.query(
        "SELECT email, email_verified, can_publish FROM users WHERE id = 'usr_old'",
      );
      await client2.end();
      // Milestone 1 users become verified publishers (migration 3).
      expect(rows[0]).toEqual({
        email: "old@example.com",
        email_verified: true,
        can_publish: true,
      });
    });
  });
} else {
  describe.skip("db-postgres (set DATABASE_URL_TEST to run)", () => {
    test("skipped", () => {});
  });
}
