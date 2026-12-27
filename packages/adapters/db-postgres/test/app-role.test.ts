import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { DependencyUnavailableError } from "@dropsite/server";
import {
  describeDatabaseContract,
  describeRegistryContract,
} from "@dropsite/server/testing";
import {
  DEFAULT_APP_ROLE,
  createPool,
  createPostgresDatabase,
  createPostgresRegistry,
  setupAppRole,
  type PostgresDatabase,
  type PostgresRegistry,
} from "../src/index.js";

/**
 * The API on a managed Postgres (spec/milestone-3/api.md#database): the
 * migrations run as an owner that is not a superuser, and the server connects
 * as `dropsite_app`. PGBOUNCER_URL points at a PgBouncer in transaction mode
 * with one server connection per pool, in front of the same server.
 */
const url = process.env.DATABASE_URL_TEST;
const poolerUrl = process.env.PGBOUNCER_URL;
if (!url && process.env.CI) {
  throw new Error(
    "DATABASE_URL_TEST must be set in CI to run the db-postgres tests.",
  );
}
if (!poolerUrl && process.env.CI) {
  throw new Error("PGBOUNCER_URL must be set in CI (M3-API-006).");
}

const OWNER = "dropsite_test_owner";
const OWNER_PASSWORD = "dropsite-test-owner-password";
const APP_PASSWORD = "dropsite-test-app-password";

const registries: PostgresRegistry[] = [];
const databases: PostgresDatabase[] = [];
const pools: pg.Pool[] = [];
const schemas: string[] = [];
const ownDatabases: string[] = [];
const schemaOf = new Map<unknown, string>();

/** `base` with another user, password and, optionally, database. */
function as(
  base: string,
  user: string,
  password: string,
  database?: string,
): string {
  const next = new URL(base);
  next.username = user;
  next.password = password;
  if (database) next.pathname = `/${database}`;
  return next.toString();
}

async function admin(...statements: string[]): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

/**
 * An owner like a managed database's: not a superuser, and holding the data
 * roles only as their creator would, with no right to switch to them.
 */
async function createOwner(): Promise<void> {
  const create = (role: string, attributes: string) =>
    `DO $$ BEGIN CREATE ROLE ${role} ${attributes}; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`;
  await admin(
    create("dropsite_data", "NOLOGIN NOBYPASSRLS"),
    create("dropsite_maintenance", "NOLOGIN NOBYPASSRLS"),
    create(OWNER, "LOGIN CREATEROLE BYPASSRLS"),
    `ALTER ROLE ${OWNER} PASSWORD '${OWNER_PASSWORD}'`,
    `GRANT dropsite_data, dropsite_maintenance TO ${OWNER} WITH ADMIN OPTION, INHERIT FALSE, SET FALSE`,
  );
}

/** A schema migrated by the owner, with the app role set up in it. */
async function freshSchema(): Promise<string> {
  const schema = `m3_${randomBytes(6).toString("hex")}`;
  await admin(`CREATE SCHEMA ${schema} AUTHORIZATION ${OWNER}`);
  schemas.push(schema);
  const ownerUrl = as(url!, OWNER, OWNER_PASSWORD);
  const owner = createPostgresRegistry({
    connectionString: ownerUrl,
    poolConfig: { options: `-c search_path=${schema}`, max: 1 },
  });
  await owner.migrate();
  await owner.close();
  await setupAppRole({
    connectionString: ownerUrl,
    password: APP_PASSWORD,
    schema,
  });
  return schema;
}

const appConfig = (schema: string, max: number) => ({
  connectionString: as(url!, DEFAULT_APP_ROLE, APP_PASSWORD),
  poolConfig: {
    options: `-c search_path=${schema}`,
    max,
    idleTimeoutMillis: 1000,
  },
});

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

beforeAll(async () => {
  if (url) await createOwner();
});

afterAll(async () => {
  await Promise.all([
    ...registries.map((r) => r.close()),
    ...databases.map((d) => d.close()),
    ...pools.map((p) => p.end()),
  ]);
  if (!url) return;
  for (const schema of schemas)
    await admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  for (const name of ownDatabases)
    await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
});

if (url) {
  describe("M3-API-003 as dropsite_app", () => {
    describeRegistryContract(
      "db-postgres as dropsite_app",
      async () => {
        // One per test: give back the last one's connections.
        await registries.pop()?.close();
        const schema = await freshSchema();
        const registry = createPostgresRegistry(appConfig(schema, 12));
        registries.push(registry);
        schemaOf.set(registry, schema);
        return registry;
      },
      (registry, user) => seedUser(schemaOf.get(registry)!, user),
    );

    describeDatabaseContract("db-postgres as dropsite_app", async () => {
      await databases.pop()?.close();
      const database = createPostgresDatabase(
        appConfig(await freshSchema(), 24),
      );
      databases.push(database);
      return database;
    });
  });

  describe("the app role", () => {
    let schema: string;
    let client: pg.Client;

    beforeAll(async () => {
      schema = await freshSchema();
      client = new pg.Client({
        connectionString: as(url, DEFAULT_APP_ROLE, APP_PASSWORD),
        options: `-c search_path=${schema}`,
      });
      await client.connect();
    });

    afterAll(async () => {
      await client?.end();
    });

    test("M3-API-003 it cannot create a role, alter a table, become the owner or bypass row-level security", async () => {
      const { rows } = await client.query(
        "SELECT rolsuper, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user",
      );
      expect(rows).toEqual([
        { rolsuper: false, rolcreaterole: false, rolbypassrls: false },
      ]);
      await expect(client.query("CREATE ROLE intruder")).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        client.query("ALTER TABLE documents DISABLE ROW LEVEL SECURITY"),
      ).rejects.toThrow(/must be owner/);
      await expect(client.query(`SET ROLE ${OWNER}`)).rejects.toThrow(
        /permission denied/,
      );
    });

    test("M3-API-003 it reads no data table without switching role", async () => {
      for (const table of ["collections", "documents", "files"])
        await expect(client.query(`SELECT * FROM ${table}`)).rejects.toThrow(
          /permission denied/,
        );
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE dropsite_data");
      expect((await client.query("SELECT * FROM documents")).rows).toEqual([]);
      await client.query("ROLLBACK");
    });

    test("M3-API-003 a role that already has more rights is refused", async () => {
      const role = "dropsite_test_toomuch";
      await admin(
        `DO $$ BEGIN CREATE ROLE ${role} LOGIN BYPASSRLS; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`,
        `ALTER ROLE ${role} BYPASSRLS`,
        `GRANT ${role} TO ${OWNER} WITH ADMIN OPTION`,
      );
      await expect(
        setupAppRole({
          connectionString: as(url, OWNER, OWNER_PASSWORD),
          password: APP_PASSWORD,
          role,
          schema,
        }),
      ).rejects.toThrow(/more rights/);
    });

    test("setting it up again is safe", async () => {
      await setupAppRole({
        connectionString: as(url, OWNER, OWNER_PASSWORD),
        password: APP_PASSWORD,
        schema,
      });
    });
  });

  describe("connections", () => {
    const backend = async (pool: pg.Pool) =>
      (await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!.pid;

    test("M3-API-004 after the server closes a connection, the next query uses a new one", async () => {
      const pool = createPool({ connectionString: url, max: 1 });
      pools.push(pool);
      const first = await backend(pool);
      await admin(`SELECT pg_terminate_backend(${first})`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await backend(pool)).not.toBe(first);
    });

    test("M3-API-004 a connection idle too long is replaced, not reused", async () => {
      let now = 0;
      const pool = createPool({
        connectionString: url,
        max: 1,
        maxIdleMs: 1000,
        clock: () => now,
      });
      pools.push(pool);
      const first = await backend(pool);
      now += 1000;
      expect(await backend(pool)).toBe(first);
      now += 1001;
      expect(await backend(pool)).not.toBe(first);
    });

    test("M3-API-007 a database that refuses connections is unavailable, not an internal error", async () => {
      // 53300, the class Neon uses when the compute allowance is used up.
      const role = "dropsite_test_refused";
      await admin(
        `DO $$ BEGIN CREATE ROLE ${role} LOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`,
        `ALTER ROLE ${role} PASSWORD '${APP_PASSWORD}' CONNECTION LIMIT 0`,
      );
      const pool = createPool({
        connectionString: as(url, role, APP_PASSWORD),
      });
      pools.push(pool);
      await expect(pool.query("SELECT 1")).rejects.toBeInstanceOf(
        DependencyUnavailableError,
      );
      await expect(pool.connect()).rejects.toBeInstanceOf(
        DependencyUnavailableError,
      );
    });
  });
}

describe.skipIf(!url || !poolerUrl)("behind a transaction pooler", () => {
  test("M3-API-007 a database that stops accepting behind the pooler answers unavailable on the query", async () => {
    const role = "dropsite_test_refused";
    await admin(
      `DO $$ BEGIN CREATE ROLE ${role} LOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`,
      `ALTER ROLE ${role} PASSWORD '${APP_PASSWORD}' CONNECTION LIMIT -1`,
    );
    const pool = createPool({
      connectionString: as(poolerUrl!, role, APP_PASSWORD),
    });
    pools.push(pool);
    // A pooler left by an earlier run remembers the failed login for a while.
    await vi.waitFor(() => pool.query("SELECT 1"), {
      timeout: 20_000,
      interval: 500,
    });
    // The pooler keeps taking clients, and its next login to the server fails.
    await admin(
      `ALTER ROLE ${role} CONNECTION LIMIT 0`,
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${role}'`,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(pool.query("SELECT 1")).rejects.toBeInstanceOf(
      DependencyUnavailableError,
    );
    const client = await pool.connect();
    await expect(client.query("SELECT 1")).rejects.toBeInstanceOf(
      DependencyUnavailableError,
    );
    client.release(true);
    await admin(`ALTER ROLE ${role} CONNECTION LIMIT -1`);
  }, 30_000);

  test("M3-API-006 two sites in turn on one server connection stay apart", async () => {
    const name = `m3_pooler_${randomBytes(6).toString("hex")}`;
    await admin(`CREATE DATABASE ${name} OWNER ${OWNER}`);
    ownDatabases.push(name);
    const ownerUrl = as(url!, OWNER, OWNER_PASSWORD, name);
    const owner = createPostgresRegistry({ connectionString: ownerUrl });
    await owner.migrate();
    await owner.close();
    await setupAppRole({ connectionString: ownerUrl, password: APP_PASSWORD });

    const connectionString = as(
      poolerUrl!,
      DEFAULT_APP_ROLE,
      APP_PASSWORD,
      name,
    );
    const database = createPostgresDatabase({
      connectionString,
      poolConfig: { max: 2 },
    });
    databases.push(database);
    const pool = createPool({ connectionString, max: 1 });
    pools.push(pool);
    const scope = (siteId: string) => ({
      siteId,
      userId: "usr_ana",
      isSiteOwner: true,
    });
    const document = (id: string) => ({
      collection: "notes",
      id,
      data: { id },
      visibility: "site" as const,
      now: new Date(),
      maxDocuments: 10,
      maxCollections: 10,
    });
    const list = async (siteId: string) =>
      (
        await database.listDocuments(scope(siteId), "notes", {
          limit: 10,
          order: "asc",
        })
      ).items.map((d) => d.id);
    const session = async () =>
      (
        await pool.query<{ pid: number; role: string; site: string | null }>(
          "SELECT pg_backend_pid() AS pid, current_user AS role, nullif(current_setting('dropsite.site_id', true), '') AS site",
        )
      ).rows[0]!;

    const before = await session();
    await database.createDocument(scope("site_a"), document("doc_a"));
    const between = await session();
    await database.createDocument(scope("site_b"), document("doc_b"));
    expect(await list("site_a")).toEqual(["doc_a"]);
    expect(await list("site_b")).toEqual(["doc_b"]);

    // One server connection served all of it, and kept nothing of a site.
    expect(between.pid).toBe(before.pid);
    expect(between).toMatchObject({ role: DEFAULT_APP_ROLE, site: null });
  });
});
