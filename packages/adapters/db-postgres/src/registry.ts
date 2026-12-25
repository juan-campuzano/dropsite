import pg from "pg";
import {
  InvalidCursorError,
  type AccessTokenRecord,
  type ClaimResult,
  type CreateUserResult,
  type DeployRecord,
  type Registry,
  type SiteFile,
  type SiteRecord,
  type User,
} from "@dropsite/server";
import { MIGRATIONS } from "./migrations.js";

export interface PostgresRegistryOptions {
  /** A `postgres://` connection string. Ignored when `pool` is given. */
  connectionString?: string;
  /** An existing pool. The registry does not close it. */
  pool?: pg.Pool;
  /** Extra pool settings, for example `options: "-c search_path=..."` in tests. */
  poolConfig?: pg.PoolConfig;
  /**
   * Called when an idle connection fails, for example when Postgres
   * restarts. Without a listener such an error would end the process.
   */
  onPoolError?: (error: Error) => void;
}

export interface PostgresRegistry extends Registry {
  /** Applies pending schema migrations. Safe to run from several processes at once. */
  migrate(): Promise<void>;
  /** Closes the pool if the registry created it. */
  close(): Promise<void>;
}

/** Arbitrary constant identifying the dropsite migration lock. */
const MIGRATION_LOCK_ID = 727_274_001;
/** `lastUsedAt` is written at most this often per token. */
const LAST_USED_RESOLUTION_MS = 60_000;

const iso = (value: Date | null): string | null =>
  value === null ? null : value.toISOString();

interface UserRow {
  id: string;
  email: string;
  name: string;
}
interface SiteRow {
  name: string;
  owner_id: string;
  visibility: SiteRecord["visibility"];
  created_at: Date;
  live_deploy_id: string | null;
  last_deployed_at: Date | null;
}
interface DeployRow {
  id: string;
  seq: string;
  site_name: string;
  status: DeployRecord["status"];
  created_by: string;
  created_at: Date;
  expires_at: Date;
  finalized_at: Date | null;
  files: SiteFile[];
}
interface TokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  label: string | null;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

const toUser = (row: UserRow): User => ({
  id: row.id,
  name: row.name,
  email: row.email,
});

const toSite = (row: SiteRow): SiteRecord => ({
  name: row.name,
  ownerId: row.owner_id,
  visibility: row.visibility,
  createdAt: row.created_at.toISOString(),
  liveDeployId: row.live_deploy_id,
  lastDeployedAt: iso(row.last_deployed_at),
});

const toDeploy = (row: DeployRow): DeployRecord => ({
  id: row.id,
  site: row.site_name,
  status: row.status,
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  expiresAt: row.expires_at.toISOString(),
  finalizedAt: iso(row.finalized_at),
  files: row.files,
});

const toToken = (row: TokenRow): AccessTokenRecord => ({
  id: row.id,
  userId: row.user_id,
  tokenHash: row.token_hash,
  label: row.label,
  createdAt: row.created_at.toISOString(),
  lastUsedAt: iso(row.last_used_at),
  revokedAt: iso(row.revoked_at),
});

const SITE_COLUMNS =
  "name, owner_id, visibility, created_at, live_deploy_id, last_deployed_at";
const DEPLOY_COLUMNS =
  "d.id, d.seq, s.name AS site_name, d.status, d.created_by, d.created_at, d.expires_at, d.finalized_at, d.files";

/**
 * `Registry` on Postgres (milestone 1). Race safety comes from the database:
 * a partial unique index on live site names, row locks on the user for the
 * site limit and on the site for deploy state changes.
 */
export function createPostgresRegistry(
  options: PostgresRegistryOptions,
): PostgresRegistry {
  const ownsPool = options.pool === undefined;
  const pool =
    options.pool ??
    new pg.Pool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });

  if (ownsPool) pool.on("error", (error) => options.onPoolError?.(error));

  async function transaction<T>(
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    async migrate() {
      await transaction(async (client) => {
        await client.query("SELECT pg_advisory_xact_lock($1)", [
          MIGRATION_LOCK_ID,
        ]);
        await client.query(
          "CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
        );
        const { rows } = await client.query<{ version: number }>(
          "SELECT version FROM schema_migrations",
        );
        const applied = new Set(rows.map((r) => r.version));
        for (const migration of MIGRATIONS) {
          if (applied.has(migration.version)) continue;
          await client.query(migration.sql);
          await client.query(
            "INSERT INTO schema_migrations (version, name) VALUES ($1, $2)",
            [migration.version, migration.name],
          );
        }
      });
    },

    async close() {
      if (ownsPool) await pool.end();
    },

    async ping() {
      await pool.query("SELECT 1");
    },

    async createUser(user): Promise<CreateUserResult> {
      const { rows } = await pool.query<UserRow>(
        `INSERT INTO users (id, email, name, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT ((lower(email))) DO NOTHING
         RETURNING id, email, name`,
        [user.id, user.email, user.name, user.createdAt],
      );
      return rows[0]
        ? { kind: "created", user: toUser(rows[0]) }
        : { kind: "email_taken" };
    },

    async findUserByEmail(email) {
      const { rows } = await pool.query<UserRow>(
        "SELECT id, email, name FROM users WHERE lower(email) = lower($1)",
        [email],
      );
      return rows[0] ? toUser(rows[0]) : null;
    },

    async listUsers() {
      const { rows } = await pool.query<UserRow>(
        "SELECT id, email, name FROM users ORDER BY created_at, id",
      );
      return rows.map(toUser);
    },

    async createAccessToken(token) {
      await pool.query(
        "INSERT INTO access_tokens (id, user_id, token_hash, label, created_at) VALUES ($1, $2, $3, $4, $5)",
        [token.id, token.userId, token.tokenHash, token.label, token.createdAt],
      );
    },

    async listAccessTokens(userId) {
      const { rows } = await pool.query<TokenRow>(
        "SELECT * FROM access_tokens WHERE user_id = $1 ORDER BY created_at, id",
        [userId],
      );
      return rows.map(toToken);
    },

    async revokeAccessToken(id, { now }) {
      const { rowCount } = await pool.query(
        "UPDATE access_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1",
        [id, now],
      );
      return (rowCount ?? 0) > 0;
    },

    async findUserByTokenHash(tokenHash, { now }) {
      const { rows } = await pool.query<
        UserRow & { token_id: string; last_used_at: Date | null }
      >(
        `SELECT u.id, u.email, u.name, t.id AS token_id, t.last_used_at
           FROM access_tokens t JOIN users u ON u.id = t.user_id
          WHERE t.token_hash = $1 AND t.revoked_at IS NULL`,
        [tokenHash],
      );
      const row = rows[0];
      if (!row) return null;
      if (
        row.last_used_at === null ||
        now.getTime() - row.last_used_at.getTime() >= LAST_USED_RESOLUTION_MS
      ) {
        await pool.query(
          "UPDATE access_tokens SET last_used_at = $2 WHERE id = $1",
          [row.token_id, now],
        );
      }
      return toUser(row);
    },

    async getSite(name) {
      const { rows } = await pool.query<SiteRow>(
        `SELECT ${SITE_COLUMNS} FROM sites WHERE name = $1 AND deleted_at IS NULL`,
        [name],
      );
      return rows[0] ? toSite(rows[0]) : null;
    },

    async listSitesByOwner(ownerId) {
      const { rows } = await pool.query<SiteRow>(
        `SELECT ${SITE_COLUMNS} FROM sites WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY name COLLATE "C"`,
        [ownerId],
      );
      return rows.map(toSite);
    },

    async claimSite(
      name,
      ownerId,
      { now, maxSites, visibility },
    ): Promise<ClaimResult> {
      return transaction(async (client) => {
        // Serializes the claims of one user, so the site limit holds under concurrency.
        await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [
          ownerId,
        ]);

        const resolveExisting = async (): Promise<ClaimResult | null> => {
          const { rows } = await client.query<SiteRow>(
            `SELECT ${SITE_COLUMNS} FROM sites WHERE name = $1 AND deleted_at IS NULL`,
            [name],
          );
          if (!rows[0]) return null;
          return rows[0].owner_id === ownerId
            ? { kind: "existing", site: toSite(rows[0]) }
            : { kind: "taken" };
        };

        const existing = await resolveExisting();
        if (existing) return existing;

        const cooldown = await client.query(
          `SELECT 1 FROM sites
            WHERE name = $1 AND deleted_at IS NOT NULL AND owner_id <> $2 AND cooldown_until > $3
            LIMIT 1`,
          [name, ownerId, now],
        );
        if ((cooldown.rowCount ?? 0) > 0) return { kind: "cooldown" };

        const owned = await client.query<{ count: string }>(
          "SELECT count(*) FROM sites WHERE owner_id = $1 AND deleted_at IS NULL",
          [ownerId],
        );
        if (Number(owned.rows[0]!.count) >= maxSites)
          return { kind: "limit_reached" };

        const inserted = await client.query<SiteRow>(
          `INSERT INTO sites (name, owner_id, visibility, created_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (name) WHERE deleted_at IS NULL DO NOTHING
           RETURNING ${SITE_COLUMNS}`,
          [name, ownerId, visibility, now],
        );
        if (inserted.rows[0])
          return { kind: "created", site: toSite(inserted.rows[0]) };
        // Another transaction claimed the name between our check and insert.
        return (await resolveExisting()) ?? { kind: "taken" };
      });
    },

    async deleteSite(name, { now, cooldownUntil }) {
      return transaction(async (client) => {
        const { rows } = await client.query<{ key: string }>(
          `UPDATE sites SET deleted_at = $2, cooldown_until = $3
            WHERE name = $1 AND deleted_at IS NULL
            RETURNING key`,
          [name, now, cooldownUntil],
        );
        if (!rows[0]) return false;
        await client.query(
          "UPDATE deploys SET status = 'expired' WHERE site_key = $1 AND status = 'pending'",
          [rows[0].key],
        );
        return true;
      });
    },

    async createDeploy(record) {
      return transaction(async (client) => {
        const site = await client.query<{ key: string }>(
          "SELECT key FROM sites WHERE name = $1 AND deleted_at IS NULL FOR UPDATE",
          [record.site],
        );
        const siteKey = site.rows[0]?.key;
        if (siteKey === undefined) return null;
        const superseded = await client.query<{ id: string }>(
          `UPDATE deploys SET status = 'superseded'
            WHERE site_key = $1 AND status = 'pending'
            RETURNING id`,
          [siteKey],
        );
        await client.query(
          `INSERT INTO deploys (id, site_key, status, created_by, created_at, expires_at, files)
           VALUES ($1, $2, 'pending', $3, $4, $5, $6)`,
          [
            record.id,
            siteKey,
            record.createdBy,
            record.createdAt,
            record.expiresAt,
            JSON.stringify(record.files),
          ],
        );
        const deploy: DeployRecord = {
          id: record.id,
          site: record.site,
          status: "pending",
          createdBy: record.createdBy,
          createdAt: new Date(record.createdAt).toISOString(),
          expiresAt: new Date(record.expiresAt).toISOString(),
          finalizedAt: null,
          files: record.files,
        };
        return { deploy, superseded: superseded.rows.map((r) => r.id) };
      });
    },

    async getDeploy(site, id) {
      const { rows } = await pool.query<DeployRow>(
        `SELECT ${DEPLOY_COLUMNS} FROM deploys d JOIN sites s ON s.key = d.site_key
          WHERE s.name = $1 AND s.deleted_at IS NULL AND d.id = $2`,
        [site, id],
      );
      return rows[0] ? toDeploy(rows[0]) : null;
    },

    async listDeploys(site, { limit, cursor }) {
      if (cursor !== undefined && !/^\d{1,18}$/.test(cursor))
        throw new InvalidCursorError();
      const { rows } = await pool.query<DeployRow>(
        `SELECT ${DEPLOY_COLUMNS} FROM deploys d JOIN sites s ON s.key = d.site_key
          WHERE s.name = $1 AND s.deleted_at IS NULL AND ($2::bigint IS NULL OR d.seq < $2::bigint)
          ORDER BY d.seq DESC
          LIMIT $3`,
        [site, cursor ?? null, limit + 1],
      );
      const page = rows.slice(0, limit);
      const result: { deploys: DeployRecord[]; nextCursor?: string } = {
        deploys: page.map(toDeploy),
      };
      if (rows.length > limit) result.nextCursor = page[page.length - 1]!.seq;
      return result;
    },

    async finalizeDeploy(site, id, { now }) {
      return transaction(async (client) => {
        const siteRow = await client.query<{ key: string }>(
          "SELECT key FROM sites WHERE name = $1 AND deleted_at IS NULL FOR UPDATE",
          [site],
        );
        const siteKey = siteRow.rows[0]?.key;
        if (siteKey === undefined) return null;
        const { rows } = await client.query<DeployRow>(
          `SELECT ${DEPLOY_COLUMNS} FROM deploys d JOIN sites s ON s.key = d.site_key
            WHERE d.site_key = $1 AND d.id = $2
            FOR UPDATE OF d`,
          [siteKey, id],
        );
        const deploy = rows[0];
        if (!deploy) return null;
        if (deploy.status !== "pending") return toDeploy(deploy);
        if (deploy.expires_at.getTime() <= now.getTime()) {
          await client.query(
            "UPDATE deploys SET status = 'expired' WHERE seq = $1",
            [deploy.seq],
          );
          return toDeploy({ ...deploy, status: "expired" });
        }
        await client.query(
          "UPDATE deploys SET status = 'finalized', finalized_at = $2 WHERE seq = $1",
          [deploy.seq, now],
        );
        await client.query(
          "UPDATE sites SET live_deploy_id = $2, last_deployed_at = $3 WHERE key = $1",
          [siteKey, id, now],
        );
        return toDeploy({ ...deploy, status: "finalized", finalized_at: now });
      });
    },

    async hitRateLimit(key, { now, windowSeconds }) {
      const nowSeconds = Math.floor(now.getTime() / 1000);
      const windowStart =
        Math.floor(nowSeconds / windowSeconds) * windowSeconds;
      const { rows } = await pool.query<{ count: number }>(
        `INSERT INTO rate_limits (key, window_seconds, window_start, count) VALUES ($1, $2, $3, 1)
         ON CONFLICT (key, window_seconds, window_start) DO UPDATE SET count = rate_limits.count + 1
         RETURNING count`,
        [key, windowSeconds, windowStart],
      );
      // Drop finished windows now and then; a counter is never read after its window.
      if (Math.random() < 0.01) {
        await pool.query(
          "DELETE FROM rate_limits WHERE window_start + window_seconds < $1",
          [nowSeconds],
        );
      }
      return rows[0]!.count;
    },
  };
}
