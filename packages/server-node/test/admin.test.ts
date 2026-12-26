import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { createApi, loadConfig, type Registry } from "@dropsite/server";
import {
  createMemoryRegistry,
  createRecordingStorage,
} from "@dropsite/server/testing";
import {
  createPostgresRegistry,
  type PostgresRegistry,
} from "@dropsite/adapter-db-postgres";
import { runAdmin } from "../src/admin.js";

const config = loadConfig({
  DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef",
  DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth",
});

async function admin(registry: Registry, ...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runAdmin(argv, registry, {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
  });
  return { code, stdout, stderr };
}

describe("admin commands", () => {
  let registry: Registry;
  beforeEach(() => {
    registry = createMemoryRegistry();
  });

  test("users create prints the new user id; users list shows it", async () => {
    const created = await admin(
      registry,
      "users",
      "create",
      "--email",
      "ana@example.com",
      "--name",
      "Ana",
    );
    expect(created.code).toBe(0);
    expect(created.stdout).toMatch(/^usr_[A-Za-z0-9_-]+\n$/);
    const listed = await admin(registry, "users", "list");
    expect(listed.stdout).toContain("ana@example.com");
    expect(listed.stdout).toContain(created.stdout.trim());
  });

  test("users create refuses a duplicate email", async () => {
    await admin(
      registry,
      "users",
      "create",
      "--email",
      "ana@example.com",
      "--name",
      "Ana",
    );
    const again = await admin(
      registry,
      "users",
      "create",
      "--email",
      "ANA@example.com",
      "--name",
      "Ana 2",
    );
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already exists");
  });

  test("M1-AUTH-006 tokens create prints a ds_pat_ token once, on stdout only", async () => {
    await admin(
      registry,
      "users",
      "create",
      "--email",
      "ana@example.com",
      "--name",
      "Ana",
    );
    const created = await admin(
      registry,
      "tokens",
      "create",
      "--email",
      "ana@example.com",
      "--label",
      "laptop",
    );
    expect(created.code).toBe(0);
    expect(created.stdout).toMatch(/^ds_pat_[A-Za-z0-9_-]{43}\n$/);
    const token = created.stdout.trim();
    expect(created.stderr).not.toContain(token);

    const listed = await admin(
      registry,
      "tokens",
      "list",
      "--email",
      "ana@example.com",
    );
    expect(listed.stdout).toContain("laptop");
    expect(listed.stdout).not.toContain(token);
  });

  test("a created token authenticates GET /me", async () => {
    await admin(
      registry,
      "users",
      "create",
      "--email",
      "ana@example.com",
      "--name",
      "Ana",
    );
    const token = (
      await admin(registry, "tokens", "create", "--email", "ana@example.com")
    ).stdout.trim();
    const res = await createApi({
      config,
      registry,
      storage: createRecordingStorage(),
    }).request("/v1/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      name: "Ana",
      email: "ana@example.com",
    });
  });

  test("M1-AUTH-003 a token revoked with the admin command answers 401", async () => {
    await admin(
      registry,
      "users",
      "create",
      "--email",
      "ana@example.com",
      "--name",
      "Ana",
    );
    const token = (
      await admin(registry, "tokens", "create", "--email", "ana@example.com")
    ).stdout.trim();
    const [record] = await registry.listAccessTokens(
      (await registry.findUserByEmail("ana@example.com"))!.id,
    );
    const revoked = await admin(registry, "tokens", "revoke", record!.id);
    expect(revoked.code).toBe(0);
    const res = await createApi({
      config,
      registry,
      storage: createRecordingStorage(),
    }).request("/v1/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "unauthenticated",
    );
  });

  test("errors and usage", async () => {
    expect(
      (
        await admin(
          registry,
          "tokens",
          "create",
          "--email",
          "nobody@example.com",
        )
      ).code,
    ).toBe(1);
    expect(
      (await admin(registry, "tokens", "revoke", "tok_missing")).code,
    ).toBe(1);
    expect(
      (await admin(registry, "users", "create", "--email", "ana@example.com"))
        .code,
    ).toBe(2);
    expect(
      (
        await admin(
          registry,
          "users",
          "create",
          "--email",
          "not-an-email",
          "--name",
          "X",
        )
      ).code,
    ).toBe(2);
    expect((await admin(registry, "users", "frobnicate")).code).toBe(2);
    expect((await admin(registry, "users", "list", "--bogus")).code).toBe(2);
    const usage = await admin(registry, "nope");
    expect(usage.stderr).toContain("Usage: dropsite-server");
  });
});

const url = process.env.DATABASE_URL_TEST;
describe.skipIf(!url)("admin commands on db-postgres", () => {
  let registry: PostgresRegistry;
  const schema = `t_${randomBytes(6).toString("hex")}`;

  afterAll(async () => {
    await registry?.close();
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  test("M1-AUTH-006 the registry stores no column that equals the printed token", async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    registry = createPostgresRegistry({
      connectionString: url,
      poolConfig: { options: `-c search_path=${schema}` },
    });
    await registry.migrate();
    await admin(
      registry,
      "users",
      "create",
      "--email",
      "ana@example.com",
      "--name",
      "Ana",
    );
    const token = (
      await admin(registry, "tokens", "create", "--email", "ana@example.com")
    ).stdout.trim();
    expect(token).toMatch(/^ds_pat_[A-Za-z0-9_-]{43}$/);

    const tables = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1",
      [schema],
    );
    let values = 0;
    for (const { table_name } of tables.rows) {
      const { rows } = await client.query(
        `SELECT * FROM ${schema}.${table_name}`,
      );
      for (const row of rows) {
        for (const value of Object.values(row)) {
          values++;
          expect(String(value)).not.toBe(token);
          expect(String(value)).not.toContain(token);
        }
      }
    }
    const stored = await client.query(
      `SELECT token_hash FROM ${schema}.access_tokens`,
    );
    expect(stored.rows[0].token_hash).toBe(
      createHash("sha256").update(token).digest("hex"),
    );
    await client.end();
    expect(values).toBeGreaterThan(0);
  });
});
