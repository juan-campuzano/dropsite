import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, test } from "vitest";
import { describeRegistryContract } from "@dropsite/server/testing";
import { createPostgresRegistry, type PostgresRegistry } from "../src/index.js";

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
    async () => (await freshRegistry()).registry,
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
      expect(rows.map((r) => r.version)).toEqual([1]);
    });

    test("M1-AUTH-006 the registry stores no column that equals the token", async () => {
      const { registry, schema } = await freshRegistry();
      const token = `ds_pat_${randomBytes(32).toString("base64url")}`;
      await registry.createUser({
        id: "usr_ana",
        name: "Ana",
        email: "ana@example.com",
        createdAt: new Date().toISOString(),
      });
      await registry.createAccessToken({
        id: "tok_1",
        userId: "usr_ana",
        tokenHash: createHash("sha256").update(token).digest("hex"),
        label: "laptop",
        createdAt: new Date().toISOString(),
      });
      await registry.findUserByTokenHash(
        createHash("sha256").update(token).digest("hex"),
        { now: new Date() },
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
  });
} else {
  describe.skip("db-postgres (set DATABASE_URL_TEST to run)", () => {
    test("skipped", () => {});
  });
}
