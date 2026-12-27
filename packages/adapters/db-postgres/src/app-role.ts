import pg from "pg";

/**
 * The tables that only the data roles reach, under row-level security
 * (migrations 4 and 5). The app role gets no direct privilege on them.
 */
export const DATA_TABLES = ["collections", "documents", "files"] as const;

export const DEFAULT_APP_ROLE = "dropsite_app";

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const APP_ROLE_LOCK_ID = 4_712_003;

export interface AppRoleOptions {
  /** The owner's direct connection string: the role that runs the migrations. */
  connectionString: string;
  /** Password of the app role. Set on every run. */
  password: string;
  role?: string;
  /** The schema holding the tables; the connection's current one by default. */
  schema?: string;
}

/**
 * A role that existed before the setup keeps what it had, such as the
 * membership that gives a managed database's users `BYPASSRLS`. Refuse it.
 */
async function checkLeastPrivilege(
  client: pg.Client,
  role: string,
): Promise<void> {
  const { rows } = await client.query<{ excess: string }>(
    `SELECT 'superuser' AS excess FROM pg_roles WHERE rolname = $1 AND rolsuper
     UNION ALL SELECT 'BYPASSRLS' FROM pg_roles WHERE rolname = $1 AND rolbypassrls
     UNION ALL SELECT 'CREATEROLE' FROM pg_roles WHERE rolname = $1 AND rolcreaterole
     UNION ALL SELECT 'membership of ' || r.rolname
       FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles u ON u.oid = m.member
      WHERE u.rolname = $1
        AND r.rolname NOT IN ('dropsite_data', 'dropsite_maintenance')`,
    [role],
  );
  if (rows.length > 0)
    throw new Error(
      `Role ${role} has more rights than the API may have: ${rows.map((r) => r.excess).join(", ")}. Drop it or choose another name.`,
    );
}

/**
 * Creates or updates the least-privilege role the API connects as
 * (spec/milestone-3/api.md#roles-and-row-level-security): it owns nothing,
 * cannot create roles or bypass row-level security, reads and writes the
 * control tables, and reaches documents and files only by switching to the
 * data roles. Run it after the migrations, on every deploy, so new tables are
 * granted too.
 */
export async function setupAppRole(options: AppRoleOptions): Promise<void> {
  const role = options.role ?? DEFAULT_APP_ROLE;
  if (!ROLE_NAME.test(role)) throw new Error(`Invalid role name: ${role}`);
  if (options.password.length < 16)
    throw new Error("The app role's password needs at least 16 characters.");

  const client = new pg.Client({
    connectionString: options.connectionString,
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    // Roles are shared by the whole server: one setup at a time.
    await client.query("SELECT pg_advisory_xact_lock($1)", [APP_ROLE_LOCK_ID]);
    const schema =
      options.schema ??
      (await client.query<{ s: string }>("SELECT current_schema() AS s"))
        .rows[0]!.s;
    const name = client.escapeIdentifier(role);
    const quotedSchema = client.escapeIdentifier(schema);
    const password = client.escapeLiteral(options.password);

    const exists = await client.query(
      "SELECT 1 FROM pg_roles WHERE rolname = $1",
      [role],
    );
    await client.query(
      exists.rowCount
        ? `ALTER ROLE ${name} LOGIN PASSWORD ${password}`
        : `CREATE ROLE ${name} LOGIN NOCREATEDB NOCREATEROLE PASSWORD ${password}`,
    );
    // Since PostgreSQL 16 a membership does not by itself allow SET ROLE.
    await client.query(
      `GRANT dropsite_data, dropsite_maintenance TO ${name} WITH INHERIT FALSE, SET TRUE`,
    );
    await client.query(`GRANT USAGE ON SCHEMA ${quotedSchema} TO ${name}`);

    const { rows } = await client.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = $1",
      [schema],
    );
    const controlTables = rows
      .map((r) => r.tablename)
      .filter((t) => !(DATA_TABLES as readonly string[]).includes(t))
      .map((t) => `${quotedSchema}.${client.escapeIdentifier(t)}`);
    await client.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${controlTables.join(", ")} TO ${name}`,
    );
    await client.query(
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${quotedSchema} TO ${name}`,
    );
    await checkLeastPrivilege(client, role);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
