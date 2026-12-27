import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { describeDatabaseContract } from "@dropsite/server/testing";
import {
  createPostgresDatabase,
  createPostgresRegistry,
  type PostgresDatabase,
} from "../src/index.js";

/**
 * The Database port on Postgres, against DATABASE_URL_TEST, each database in
 * its own schema migrated by the registry. CI requires the variable.
 */
const url = process.env.DATABASE_URL_TEST;
if (!url && process.env.CI) {
  throw new Error(
    "DATABASE_URL_TEST must be set in CI to run the db-postgres tests.",
  );
}

const databases: PostgresDatabase[] = [];
const schemas: string[] = [];

async function freshSchema(): Promise<string> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  schemas.push(schema);
  const registry = createPostgresRegistry({
    connectionString: url,
    poolConfig: { options: `-c search_path=${schema}`, max: 4 },
  });
  await registry.migrate();
  await registry.close();
  return schema;
}

async function freshDatabase(): Promise<PostgresDatabase> {
  const schema = await freshSchema();
  const database = createPostgresDatabase({
    connectionString: url,
    poolConfig: {
      options: `-c search_path=${schema}`,
      max: 24,
      idleTimeoutMillis: 1000,
    },
  });
  databases.push(database);
  return database;
}

afterAll(async () => {
  await Promise.all([...databases.map((d) => d.close())]);
  if (!url || schemas.length === 0) return;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  for (const schema of schemas)
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

if (url) {
  describeDatabaseContract("db-postgres", async () => {
    // One per test: give back the last one's connections.
    await databases.pop()?.close();
    return freshDatabase();
  });

  describe("db-postgres isolation (spec/milestone-2/data.md#isolation)", () => {
    const DATA_TABLES = ["collections", "documents", "files"];
    let schema: string;
    let client: pg.Client;

    /** Runs `sql` as dropsite_data with the given settings, in one transaction. */
    async function asDataRole(
      settings: Record<string, string>,
      sql: string,
      params: unknown[] = [],
    ): Promise<pg.QueryResult> {
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE dropsite_data");
        for (const [key, value] of Object.entries(settings))
          await client.query("SELECT set_config($1, $2, true)", [key, value]);
        return await client.query(sql, params);
      } finally {
        await client.query("ROLLBACK");
      }
    }

    beforeAll(async () => {
      schema = await freshSchema();
      client = new pg.Client({
        connectionString: url,
        options: `-c search_path=${schema}`,
      });
      await client.connect();
      // Rows of sites A and B in every data table, written with RLS off for
      // this admin session only (the table owner is bound by FORCE too).
      await client.query("BEGIN");
      await client.query("SET LOCAL row_security = off");
      for (const table of DATA_TABLES)
        await client.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
      for (const [site, owner, visibility] of [
        ["site_a", "usr_ben", "site"],
        ["site_a", "usr_ben", "owner"],
        ["site_b", "usr_cid", "site"],
      ]) {
        await client.query(
          `INSERT INTO documents (site_id, id, collection, owner_id, visibility, data, created_at, updated_at)
           VALUES ($1, $2, 'notes', $3, $4, '{}', now(), now())`,
          [site, `doc_${randomBytes(4).toString("hex")}`, owner, visibility],
        );
      }
      await client.query(
        `INSERT INTO collections (site_id, name, document_count) VALUES ('site_a', 'notes', 2), ('site_b', 'notes', 1)`,
      );
      for (const [site, status] of [
        ["site_a", "ready"],
        ["site_b", "pending"],
      ]) {
        await client.query(
          `INSERT INTO files (site_id, id, site, name, size, content_type, sha256, owner_id, status, created_at)
           VALUES ($1, $2, $1, 'x.txt', 1, 'text/plain', $3, 'usr_ben', $4, now())`,
          [
            site,
            `file_${randomBytes(4).toString("hex")}`,
            "a".repeat(64),
            status,
          ],
        );
      }
      for (const table of DATA_TABLES)
        await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      await client.query("COMMIT");
    });

    afterAll(async () => {
      await client?.end();
    });

    test("M2-ISO-002 row-level security is enabled and forced on every data table, and dropsite_data cannot bypass it", async () => {
      const { rows } = await client.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = ANY($2) ORDER BY c.relname`,
        [schema, DATA_TABLES],
      );
      expect(rows).toEqual(
        [...DATA_TABLES].sort().map((relname) => ({
          relname,
          relrowsecurity: true,
          relforcerowsecurity: true,
        })),
      );
      const roles = await client.query(
        "SELECT rolname, rolbypassrls, rolsuper, rolcanlogin FROM pg_roles WHERE rolname IN ('dropsite_data', 'dropsite_maintenance') ORDER BY rolname",
      );
      expect(roles.rows).toEqual(
        ["dropsite_data", "dropsite_maintenance"].map((rolname) => ({
          rolname,
          rolbypassrls: false,
          rolsuper: false,
          rolcanlogin: false,
        })),
      );
    });

    test("M2-ISO-003 a query with no WHERE clause sees only the set site's rows, and none without a site", async () => {
      for (const table of DATA_TABLES) {
        const a = await asDataRole(
          { "dropsite.site_id": "site_a", "dropsite.site_owner": "true" },
          `SELECT site_id FROM ${table}`,
        );
        expect(a.rows.length, table).toBeGreaterThan(0);
        expect(new Set(a.rows.map((r) => r.site_id)), table).toEqual(
          new Set(["site_a"]),
        );
        const none = await asDataRole({}, `SELECT site_id FROM ${table}`);
        expect(none.rows, table).toEqual([]);
      }
    });

    test("M2-ISO-004 an owner document is visible only to its owner and the site owner", async () => {
      const query =
        "SELECT visibility FROM documents WHERE visibility = 'owner'";
      const dee = await asDataRole(
        {
          "dropsite.site_id": "site_a",
          "dropsite.user_id": "usr_dee",
          "dropsite.site_owner": "false",
        },
        query,
      );
      expect(dee.rows).toEqual([]);
      const ben = await asDataRole(
        {
          "dropsite.site_id": "site_a",
          "dropsite.user_id": "usr_ben",
          "dropsite.site_owner": "false",
        },
        query,
      );
      expect(ben.rows).toHaveLength(1);
      const owner = await asDataRole(
        {
          "dropsite.site_id": "site_a",
          "dropsite.user_id": "usr_ana",
          "dropsite.site_owner": "true",
        },
        query,
      );
      expect(owner.rows).toHaveLength(1);
    });

    test("M2-ISO-005 inserting or moving a row into another site fails", async () => {
      const settings = {
        "dropsite.site_id": "site_a",
        "dropsite.user_id": "usr_ben",
        "dropsite.site_owner": "true",
      };
      await expect(
        asDataRole(
          settings,
          `INSERT INTO documents (site_id, id, collection, owner_id, visibility, data, created_at, updated_at)
           VALUES ('site_b', 'doc_x', 'notes', 'usr_ben', 'site', '{}', now(), now())`,
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        asDataRole(settings, "UPDATE documents SET site_id = 'site_b'"),
      ).rejects.toThrow(/row-level security/);
      await expect(
        asDataRole(
          settings,
          "INSERT INTO collections (site_id, name, document_count) VALUES ('site_b', 'x', 1)",
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        asDataRole(settings, "UPDATE files SET site_id = 'site_b'"),
      ).rejects.toThrow(/row-level security/);
    });

    test("the maintenance role sees only pending file records, and no documents", async () => {
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE dropsite_maintenance");
        const files = await client.query("SELECT status FROM files");
        expect(files.rows).toEqual([{ status: "pending" }]);
        await expect(client.query("SELECT * FROM documents")).rejects.toThrow(
          /permission denied/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });
} else {
  describe.skip("db-postgres Database (set DATABASE_URL_TEST to run)", () => {
    test("skipped", () => {});
  });
}
