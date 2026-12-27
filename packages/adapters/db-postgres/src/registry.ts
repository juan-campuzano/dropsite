import pg from "pg";
import {
  InvalidCursorError,
  type AccessTokenRecord,
  type AccountTokenRecord,
  type AddInviteResult,
  type AuthorizationCodeRecord,
  type ClaimResult,
  type Consent,
  type DeviceCodeRecord,
  type DeviceCodeState,
  type Invite,
  type DeployRecord,
  type Registry,
  type SiteFile,
  type SiteRecord,
} from "@dropsite/server";
import { MIGRATIONS } from "./migrations.js";
import { createPool } from "./pool.js";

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
  /**
   * Every live site's id, name and visibility, for the start-up pass that brings
   * the storage's public markers in line with the registry
   * (spec/milestone-2/docker.md#migration-from-milestone-1).
   */
  listSiteVisibilities(): Promise<
    Array<{
      id: string;
      name: string;
      visibility: SiteRecord["visibility"];
    }>
  >;
}

/** Arbitrary constant identifying the dropsite migration lock. */
const MIGRATION_LOCK_ID = 727_274_001;
/** `lastUsedAt` is written at most this often per token. */
const LAST_USED_RESOLUTION_MS = 60_000;

const iso = (value: Date | null): string | null =>
  value === null ? null : value.toISOString();

interface SiteRow {
  id: string;
  name: string;
  owner_id: string;
  visibility: SiteRecord["visibility"];
  created_at: Date;
  live_deploy_id: string | null;
  last_deployed_at: Date | null;
  ai: boolean;
  realtime_epoch: number;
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
  archive_hash: string | null;
  archive_size: string | null;
}
interface TokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  label: string | null;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  kind: "pat" | "cli" | "app";
  expires_at: Date | null;
}

const toSite = (row: SiteRow): SiteRecord => ({
  id: row.id,
  name: row.name,
  ownerId: row.owner_id,
  visibility: row.visibility,
  createdAt: row.created_at.toISOString(),
  liveDeployId: row.live_deploy_id,
  lastDeployedAt: iso(row.last_deployed_at),
  ai: row.ai,
  realtimeEpoch: row.realtime_epoch,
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
  ...(row.archive_hash !== null
    ? { archive: { hash: row.archive_hash, size: Number(row.archive_size) } }
    : {}),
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

const toAccountToken = (row: TokenRow): AccountTokenRecord => ({
  ...toToken(row),
  kind: row.kind,
  expiresAt: iso(row.expires_at),
});

const DAY_MS = 24 * 60 * 60 * 1000;

const SITE_COLUMNS =
  "id, name, owner_id, visibility, created_at, live_deploy_id, last_deployed_at, ai, realtime_epoch";
const DEPLOY_COLUMNS =
  "d.id, d.seq, s.name AS site_name, d.status, d.created_by, d.created_at, d.expires_at, d.finalized_at, d.files, d.archive_hash, d.archive_size";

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
    createPool({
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
      return rows.map(toAccountToken);
    },

    async revokeAccessToken(id, { now }) {
      const { rowCount } = await pool.query(
        "UPDATE access_tokens SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1",
        [id, now],
      );
      return (rowCount ?? 0) > 0;
    },

    async getSite(name) {
      const { rows } = await pool.query<SiteRow>(
        `SELECT ${SITE_COLUMNS} FROM sites WHERE name = $1 AND deleted_at IS NULL`,
        [name],
      );
      return rows[0] ? toSite(rows[0]) : null;
    },

    async listSiteVisibilities() {
      const { rows } = await pool.query<{
        id: string;
        name: string;
        visibility: SiteRecord["visibility"];
      }>(
        `SELECT id, name, visibility FROM sites WHERE deleted_at IS NULL ORDER BY name COLLATE "C"`,
      );
      return rows;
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
          `INSERT INTO deploys (id, site_key, status, created_by, created_at, expires_at, files,
             archive_hash, archive_size)
           VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8)`,
          [
            record.id,
            siteKey,
            record.createdBy,
            record.createdAt,
            record.expiresAt,
            JSON.stringify(record.files),
            record.archive?.hash ?? null,
            record.archive?.size ?? null,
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
          ...(record.archive ? { archive: record.archive } : {}),
        };
        return { deploy, superseded: superseded.rows.map((r) => r.id) };
      });
    },

    async setDeployFiles(site, id, files) {
      await pool.query(
        `UPDATE deploys d SET files = $3 FROM sites s
          WHERE s.key = d.site_key AND s.name = $1 AND s.deleted_at IS NULL
            AND d.id = $2 AND d.status = 'pending'`,
        [site, id, JSON.stringify(files)],
      );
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

    async setSiteVisibility(name, visibility) {
      const { rows } = await pool.query<SiteRow>(
        // Restricting ends the site's subscriptions, in the same statement.
        `UPDATE sites SET visibility = $2,
           realtime_epoch = realtime_epoch + CASE WHEN $2 = 'public' THEN 0 ELSE 1 END
         WHERE name = $1 AND deleted_at IS NULL
         RETURNING ${SITE_COLUMNS}`,
        [name, visibility],
      );
      return rows[0] ? toSite(rows[0]) : null;
    },

    async createAccountToken(token) {
      await pool.query(
        `INSERT INTO access_tokens (id, user_id, token_hash, label, created_at, kind, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          token.id,
          token.userId,
          token.tokenHash,
          token.label,
          token.createdAt,
          token.kind,
          token.expiresAt,
        ],
      );
    },

    async findAccessToken(tokenHash, { now, cliIdleDays }) {
      const { rows } = await pool.query<TokenRow>(
        `SELECT * FROM access_tokens
          WHERE token_hash = $1 AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)`,
        [tokenHash, now],
      );
      const row = rows[0];
      if (!row) return null;
      const recent =
        row.last_used_at !== null &&
        now.getTime() - row.last_used_at.getTime() < LAST_USED_RESOLUTION_MS;
      if (!recent) {
        const expiresAt =
          row.kind !== "pat"
            ? new Date(now.getTime() + cliIdleDays * DAY_MS)
            : row.expires_at;
        await pool.query(
          "UPDATE access_tokens SET last_used_at = $2, expires_at = $3 WHERE id = $1",
          [row.id, now, expiresAt],
        );
        row.last_used_at = now;
        row.expires_at = expiresAt;
      }
      return toAccountToken(row);
    },

    async listAccountTokens(userId) {
      const { rows } = await pool.query<TokenRow>(
        "SELECT * FROM access_tokens WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at, id",
        [userId],
      );
      return rows.map(toAccountToken);
    },

    async countActiveAccountTokens(userId, { now }) {
      const { rows } = await pool.query<{ count: string }>(
        `SELECT count(*) FROM access_tokens
          WHERE user_id = $1 AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > $2)`,
        [userId, now],
      );
      return Number(rows[0]!.count);
    },

    async revokeAccountToken(userId, tokenId, { now }) {
      const { rowCount } = await pool.query(
        "UPDATE access_tokens SET revoked_at = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
        [tokenId, userId, now],
      );
      return (rowCount ?? 0) > 0;
    },

    async addInvite(siteId, email, { now, max }): Promise<AddInviteResult> {
      return transaction(async (client) => {
        // Serializes invites of one site, so the limit holds under concurrency.
        await client.query("SELECT 1 FROM sites WHERE id = $1 FOR UPDATE", [
          siteId,
        ]);
        const existing = await client.query<{
          email: string;
          created_at: Date;
        }>(
          "SELECT email, created_at FROM site_invites WHERE site_id = $1 AND email = $2",
          [siteId, email],
        );
        if (existing.rows[0]) {
          return {
            kind: "existing",
            invite: {
              email: existing.rows[0].email,
              createdAt: existing.rows[0].created_at.toISOString(),
            },
          };
        }
        const count = await client.query<{ count: string }>(
          "SELECT count(*) FROM site_invites WHERE site_id = $1",
          [siteId],
        );
        if (Number(count.rows[0]!.count) >= max)
          return { kind: "limit_reached" };
        await client.query(
          "INSERT INTO site_invites (site_id, email, created_at) VALUES ($1, $2, $3)",
          [siteId, email, now],
        );
        return {
          kind: "created",
          invite: { email, createdAt: now.toISOString() },
        };
      });
    },

    async removeInvite(siteId, email) {
      // The epoch rises with the removal, so neither happens without the other.
      const { rowCount } = await pool.query(
        `WITH removed AS (
           DELETE FROM site_invites WHERE site_id = $1 AND email = $2 RETURNING 1
         ), ended AS (
           UPDATE sites SET realtime_epoch = realtime_epoch + 1
           WHERE id = $1 AND EXISTS (SELECT 1 FROM removed)
         )
         SELECT 1 FROM removed`,
        [siteId, email],
      );
      return (rowCount ?? 0) > 0;
    },

    async listInvites(siteId): Promise<Invite[]> {
      const { rows } = await pool.query<{ email: string; created_at: Date }>(
        `SELECT email, created_at FROM site_invites WHERE site_id = $1 ORDER BY email COLLATE "C"`,
        [siteId],
      );
      return rows.map((r) => ({
        email: r.email,
        createdAt: r.created_at.toISOString(),
      }));
    },

    async isInvited(siteId, email) {
      const { rowCount } = await pool.query(
        "SELECT 1 FROM site_invites WHERE site_id = $1 AND email = $2",
        [siteId, email],
      );
      return (rowCount ?? 0) > 0;
    },

    async grantConsent(userId, siteId, { now }) {
      await pool.query(
        `INSERT INTO site_consents (user_id, site_id, created_at) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, site_id) DO NOTHING`,
        [userId, siteId, now],
      );
    },

    async hasConsent(userId, siteId) {
      const { rowCount } = await pool.query(
        "SELECT 1 FROM site_consents WHERE user_id = $1 AND site_id = $2",
        [userId, siteId],
      );
      return (rowCount ?? 0) > 0;
    },

    async listConsents(userId): Promise<Consent[]> {
      const { rows } = await pool.query<{
        name: string;
        id: string;
        created_at: Date;
      }>(
        `SELECT s.name, s.id, c.created_at FROM site_consents c
           JOIN sites s ON s.id = c.site_id AND s.deleted_at IS NULL
          WHERE c.user_id = $1
          ORDER BY s.name COLLATE "C"`,
        [userId],
      );
      return rows.map((r) => ({
        site: r.name,
        siteId: r.id,
        createdAt: r.created_at.toISOString(),
      }));
    },

    async revokeConsent(userId, siteId) {
      const { rowCount } = await pool.query(
        `WITH removed AS (
           DELETE FROM site_consents WHERE user_id = $1 AND site_id = $2 RETURNING 1
         ), ended AS (
           UPDATE sites SET realtime_epoch = realtime_epoch + 1
           WHERE id = $2 AND EXISTS (SELECT 1 FROM removed)
         )
         SELECT 1 FROM removed`,
        [userId, siteId],
      );
      return (rowCount ?? 0) > 0;
    },

    async createAuthorizationCode(code) {
      await pool.query(
        `INSERT INTO authorization_codes (code_hash, user_id, site_id, site, code_challenge, redirect_uri, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          code.codeHash,
          code.userId,
          code.siteId,
          code.site,
          code.codeChallenge,
          code.redirectUri,
          code.expiresAt,
        ],
      );
    },

    async consumeAuthorizationCode(codeHash, { now }) {
      const { rows } = await pool.query<{
        code_hash: string;
        user_id: string;
        site_id: string;
        site: string;
        code_challenge: string;
        redirect_uri: string;
        expires_at: Date;
      }>(
        `UPDATE authorization_codes SET used_at = $2
          WHERE code_hash = $1 AND used_at IS NULL AND expires_at > $2
          RETURNING code_hash, user_id, site_id, site, code_challenge, redirect_uri, expires_at`,
        [codeHash, now],
      );
      if (Math.random() < 0.01) {
        await pool.query(
          "DELETE FROM authorization_codes WHERE expires_at < $1",
          [new Date(now.getTime() - DAY_MS)],
        );
      }
      const row = rows[0];
      if (!row) return null;
      const code: AuthorizationCodeRecord = {
        codeHash: row.code_hash,
        userId: row.user_id,
        siteId: row.site_id,
        site: row.site,
        codeChallenge: row.code_challenge,
        redirectUri: row.redirect_uri,
        expiresAt: row.expires_at.toISOString(),
      };
      return code;
    },

    async createDeviceCode(record) {
      await pool.query(
        `INSERT INTO device_codes (device_code_hash, user_code, client_name, created_at, expires_at, interval_seconds)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          record.deviceCodeHash,
          record.userCode,
          record.clientName,
          record.createdAt,
          record.expiresAt,
          record.intervalSeconds,
        ],
      );
      if (Math.random() < 0.01) {
        await pool.query("DELETE FROM device_codes WHERE expires_at < $1", [
          new Date(Date.parse(record.createdAt) - DAY_MS),
        ]);
      }
    },

    async deleteExpiredDeviceCodes({ before }) {
      const { rowCount } = await pool.query(
        "DELETE FROM device_codes WHERE expires_at < $1",
        [before],
      );
      return rowCount ?? 0;
    },

    async findDeviceCodeByUserCode(userCode, { now }) {
      const { rows } = await pool.query<{
        device_code_hash: string;
        user_code: string;
        client_name: string | null;
        created_at: Date;
        expires_at: Date;
        interval_seconds: number;
      }>(
        `SELECT device_code_hash, user_code, client_name, created_at, expires_at, interval_seconds
           FROM device_codes
          WHERE user_code = $1 AND used_at IS NULL AND decision IS NULL AND expires_at > $2
          ORDER BY created_at DESC LIMIT 1`,
        [userCode, now],
      );
      const row = rows[0];
      if (!row) return null;
      const record: DeviceCodeRecord = {
        deviceCodeHash: row.device_code_hash,
        userCode: row.user_code,
        clientName: row.client_name,
        createdAt: row.created_at.toISOString(),
        expiresAt: row.expires_at.toISOString(),
        intervalSeconds: row.interval_seconds,
      };
      return record;
    },

    async decideDeviceCode(userCode, decision, { now }) {
      const { rowCount } = await pool.query(
        `UPDATE device_codes SET decision = $2, decided_user_id = $3
          WHERE device_code_hash = (
            SELECT device_code_hash FROM device_codes
             WHERE user_code = $1 AND used_at IS NULL AND decision IS NULL AND expires_at > $4
             ORDER BY created_at DESC LIMIT 1
             FOR UPDATE
          ) AND decision IS NULL`,
        [
          userCode,
          decision.approve ? "approved" : "denied",
          decision.approve ? decision.userId : null,
          now,
        ],
      );
      return (rowCount ?? 0) > 0;
    },

    async pollDeviceCode(deviceCodeHash, { now }): Promise<DeviceCodeState> {
      return transaction(async (client) => {
        const { rows } = await client.query<{
          client_name: string | null;
          expires_at: Date;
          interval_seconds: number;
          decision: "approved" | "denied" | null;
          decided_user_id: string | null;
          last_polled_at: Date | null;
          used_at: Date | null;
        }>(
          `SELECT client_name, expires_at, interval_seconds, decision, decided_user_id, last_polled_at, used_at
             FROM device_codes WHERE device_code_hash = $1 FOR UPDATE`,
          [deviceCodeHash],
        );
        const row = rows[0];
        if (!row || row.used_at !== null) return { kind: "invalid" };
        if (row.expires_at.getTime() <= now.getTime())
          return { kind: "expired" };
        await client.query(
          "UPDATE device_codes SET last_polled_at = $2 WHERE device_code_hash = $1",
          [deviceCodeHash, now],
        );
        if (
          row.last_polled_at !== null &&
          now.getTime() - row.last_polled_at.getTime() <
            row.interval_seconds * 1000
        )
          return { kind: "slow_down" };
        if (row.decision === null) return { kind: "pending" };
        if (row.decision === "denied") return { kind: "denied" };
        await client.query(
          "UPDATE device_codes SET used_at = $2 WHERE device_code_hash = $1",
          [deviceCodeHash, now],
        );
        return {
          kind: "approved",
          userId: row.decided_user_id!,
          clientName: row.client_name,
        };
      });
    },

    async createAppCode(code, { now }) {
      await pool.query("DELETE FROM app_codes WHERE expires_at <= $1", [now]);
      await pool.query(
        `INSERT INTO app_codes (code_hash, user_id, code_challenge, client_name, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          code.codeHash,
          code.userId,
          code.codeChallenge,
          code.clientName,
          code.expiresAt,
        ],
      );
    },

    async consumeAppCode(codeHash, { now }) {
      const { rows } = await pool.query<{
        user_id: string;
        code_challenge: string;
        client_name: string;
        expires_at: Date;
      }>("DELETE FROM app_codes WHERE code_hash = $1 RETURNING *", [codeHash]);
      const row = rows[0];
      if (!row || row.expires_at <= now) return null;
      return {
        codeHash,
        userId: row.user_id,
        codeChallenge: row.code_challenge,
        clientName: row.client_name,
        expiresAt: row.expires_at.toISOString(),
      };
    },

    async setSiteAi(name, ai) {
      const { rows } = await pool.query<SiteRow>(
        `UPDATE sites SET ai = $2 WHERE name = $1 AND deleted_at IS NULL
         RETURNING ${SITE_COLUMNS}`,
        [name, ai],
      );
      return rows[0] ? toSite(rows[0]) : null;
    },

    // The user's row is always locked before the day's instance row, so
    // concurrent reservations cannot deadlock.
    async reserveAiTokens(key, { tokens, maxUser, maxInstance }) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO ai_usage (day, site_id, user_id, tokens) VALUES ($1, $2, $3, 0)
           ON CONFLICT (day, site_id, user_id) DO NOTHING`,
          [key.day, key.siteId, key.userId],
        );
        const user = await client.query(
          `UPDATE ai_usage SET tokens = tokens + $4
           WHERE day = $1 AND site_id = $2 AND user_id = $3 AND tokens + $4 <= $5`,
          [key.day, key.siteId, key.userId, tokens, maxUser],
        );
        if (!user.rowCount) {
          await client.query("ROLLBACK");
          return { kind: "over", budget: "user" };
        }
        await client.query(
          "INSERT INTO ai_instance_usage (day, tokens) VALUES ($1, 0) ON CONFLICT (day) DO NOTHING",
          [key.day],
        );
        const instance = await client.query(
          "UPDATE ai_instance_usage SET tokens = tokens + $2 WHERE day = $1 AND tokens + $2 <= $3",
          [key.day, tokens, maxInstance],
        );
        if (!instance.rowCount) {
          await client.query("ROLLBACK");
          return { kind: "over", budget: "instance" };
        }
        await client.query("COMMIT");
        return { kind: "reserved" };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async adjustAiTokens(key, delta) {
      await transaction(async (client) => {
        await client.query(
          `UPDATE ai_usage SET tokens = greatest(tokens + $4, 0)
           WHERE day = $1 AND site_id = $2 AND user_id = $3`,
          [key.day, key.siteId, key.userId, delta],
        );
        await client.query(
          "UPDATE ai_instance_usage SET tokens = greatest(tokens + $2, 0) WHERE day = $1",
          [key.day, delta],
        );
      });
    },

    async getAiUsage({ day, siteId, userId }) {
      const { rows } = await pool.query<{ user: string; site: string }>(
        `SELECT coalesce(sum(tokens) FILTER (WHERE user_id = $3), 0) AS user,
                coalesce(sum(tokens), 0) AS site
           FROM ai_usage WHERE day = $1 AND site_id = $2`,
        [day, siteId, userId],
      );
      return { user: Number(rows[0]!.user), site: Number(rows[0]!.site) };
    },

    async deleteAiUsageBefore(day) {
      await pool.query("DELETE FROM ai_usage WHERE day < $1", [day]);
      await pool.query("DELETE FROM ai_instance_usage WHERE day < $1", [day]);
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

    async peekRateLimit(key, { now, windowSeconds }) {
      const nowSeconds = Math.floor(now.getTime() / 1000);
      const windowStart =
        Math.floor(nowSeconds / windowSeconds) * windowSeconds;
      const { rows } = await pool.query<{ count: number }>(
        "SELECT count FROM rate_limits WHERE key = $1 AND window_seconds = $2 AND window_start = $3",
        [key, windowSeconds, windowStart],
      );
      return rows[0]?.count ?? 0;
    },
  };
}
