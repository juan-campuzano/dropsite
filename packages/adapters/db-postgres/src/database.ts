import pg from "pg";
import {
  applyMergePatch,
  checkDocumentData,
  decodeCursor,
  encodeCursor,
  type CreateDocumentResult,
  type DataScope,
  type Database,
  type DocumentRecord,
  type FileRecord,
  type Page,
  type UpdateDocumentResult,
} from "@dropsite/server";
import { createPool } from "./pool.js";

export interface PostgresDatabaseOptions {
  /** A `postgres://` connection string. Ignored when `pool` is given. */
  connectionString?: string;
  /** An existing pool. The database does not close it. */
  pool?: pg.Pool;
  /** Extra pool settings, for example `options: "-c search_path=..."` in tests. */
  poolConfig?: pg.PoolConfig;
  /** Called when an idle connection fails. */
  onPoolError?: (error: Error) => void;
}

export interface PostgresDatabase extends Database {
  /** Closes the pool if the database created it. */
  close(): Promise<void>;
}

interface DocumentRow {
  id: string;
  collection: string;
  owner_id: string;
  visibility: "site" | "owner";
  data: unknown;
  created_at: Date;
  updated_at: Date;
}

const toDocument = <T>(row: DocumentRow): DocumentRecord<T> => ({
  id: row.id,
  collection: row.collection,
  data: row.data as T,
  visibility: row.visibility,
  ownerId: row.owner_id,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

interface FileRow {
  id: string;
  name: string;
  size: string;
  content_type: string;
  sha256: string;
  owner_id: string;
  status: "pending" | "ready";
  created_at: Date;
}

const toFile = (row: FileRow): FileRecord => ({
  id: row.id,
  name: row.name,
  size: Number(row.size),
  contentType: row.content_type,
  sha256: row.sha256,
  ownerId: row.owner_id,
  status: row.status,
  createdAt: row.created_at.toISOString(),
});

const FILE_COLUMNS =
  "id, name, size, content_type, sha256, owner_id, status, created_at";

/**
 * `Database` on Postgres (spec/milestone-2/data.md#isolation). Every call
 * runs in a transaction as the `dropsite_data` role, which has no
 * BYPASSRLS, with `dropsite.site_id`, `dropsite.user_id` and
 * `dropsite.site_owner` set for the row-level security policies of
 * migration 4. Queries also name the site, but the policies alone keep sites
 * apart. The tables come from the registry's `migrate()`.
 */
export function createPostgresDatabase(
  options: PostgresDatabaseOptions,
): PostgresDatabase {
  const ownsPool = options.pool === undefined;
  const pool =
    options.pool ??
    createPool({
      connectionString: options.connectionString,
      ...options.poolConfig,
    });
  if (ownsPool && options.onPoolError) pool.on("error", options.onPoolError);

  async function scoped<T>(
    scope: DataScope,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE dropsite_data");
      await client.query(
        "SELECT set_config('dropsite.site_id', $1, true), set_config('dropsite.user_id', $2, true), set_config('dropsite.site_owner', $3, true)",
        [
          scope.siteId,
          scope.userId ?? "",
          scope.isSiteOwner ? "true" : "false",
        ],
      );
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

  /** Serializes writes that change a site's document counts. */
  const lockSite = (client: pg.PoolClient, siteId: string) =>
    client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('dropsite documents ' || $1, 0))",
      [siteId],
    );

  return {
    async ping() {
      await pool.query("SELECT 1");
    },

    async close() {
      if (ownsPool) await pool.end();
    },

    createDocument<T>(
      scope: DataScope,
      input: {
        collection: string;
        id: string;
        data: T;
        visibility: "site" | "owner";
        now: Date;
        maxDocuments: number;
        maxCollections: number;
      },
    ): Promise<CreateDocumentResult<T>> {
      if (scope.userId === null)
        throw new Error("db-postgres: a document needs an owner");
      const ownerId = scope.userId;
      return scoped(scope, async (client) => {
        await lockSite(client, scope.siteId);
        const { rows } = await client.query<{
          name: string;
          document_count: number;
        }>("SELECT name, document_count FROM collections WHERE site_id = $1", [
          scope.siteId,
        ]);
        const total = rows.reduce((sum, r) => sum + r.document_count, 0);
        if (total >= input.maxDocuments)
          return { kind: "document_limit_reached" };
        if (
          !rows.some((r) => r.name === input.collection) &&
          rows.length >= input.maxCollections
        )
          return { kind: "collection_limit_reached" };
        const inserted = await client.query<DocumentRow>(
          `INSERT INTO documents (site_id, id, collection, owner_id, visibility, data, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)
           RETURNING id, collection, owner_id, visibility, data, created_at, updated_at`,
          [
            scope.siteId,
            input.id,
            input.collection,
            ownerId,
            input.visibility,
            JSON.stringify(input.data),
            input.now,
          ],
        );
        await client.query(
          `INSERT INTO collections (site_id, name, document_count) VALUES ($1, $2, 1)
           ON CONFLICT (site_id, name) DO UPDATE SET document_count = collections.document_count + 1`,
          [scope.siteId, input.collection],
        );
        return {
          kind: "created",
          document: toDocument<T>(inserted.rows[0]!),
        };
      });
    },

    getDocument<T>(scope: DataScope, collection: string, id: string) {
      return scoped(scope, async (client) => {
        const { rows } = await client.query<DocumentRow>(
          "SELECT * FROM documents WHERE site_id = $1 AND collection = $2 AND id = $3",
          [scope.siteId, collection, id],
        );
        return rows[0] ? toDocument<T>(rows[0]) : null;
      });
    },

    async listDocuments<T>(
      scope: DataScope,
      collection: string,
      page: {
        limit: number;
        cursor?: string;
        order: "asc" | "desc";
        ownerId?: string;
      },
    ): Promise<Page<DocumentRecord<T>>> {
      const after = page.cursor ? decodeCursor(page.cursor) : null;
      return scoped(scope, async (client) => {
        const params: unknown[] = [scope.siteId, collection];
        let where = "site_id = $1 AND collection = $2";
        if (page.ownerId !== undefined) {
          params.push(page.ownerId);
          where += ` AND owner_id = $${params.length}`;
        }
        const direction = page.order === "asc" ? "ASC" : "DESC";
        if (after) {
          params.push(after.createdAt, after.id);
          const op = page.order === "asc" ? ">" : "<";
          where += ` AND (created_at, id) ${op} ($${params.length - 1}::timestamptz, $${params.length}::text)`;
        }
        params.push(page.limit + 1);
        const { rows } = await client.query<DocumentRow>(
          `SELECT * FROM documents WHERE ${where}
           ORDER BY created_at ${direction}, id ${direction}
           LIMIT $${params.length}`,
          params,
        );
        const items = rows.slice(0, page.limit).map((r) => toDocument<T>(r));
        const last = items.at(-1);
        return rows.length > page.limit && last
          ? {
              items,
              nextCursor: encodeCursor({
                createdAt: last.createdAt,
                id: last.id,
              }),
            }
          : { items };
      });
    },

    patchDocument<T>(
      scope: DataScope,
      collection: string,
      id: string,
      patch: Record<string, unknown>,
      opts: { now: Date; maxBytes: number; maxDepth: number },
    ): Promise<UpdateDocumentResult<T>> {
      return scoped(scope, async (client) => {
        const { rows } = await client.query<{ data: unknown }>(
          "SELECT data FROM documents WHERE site_id = $1 AND collection = $2 AND id = $3 FOR UPDATE",
          [scope.siteId, collection, id],
        );
        if (!rows[0]) return { kind: "not_found" };
        const data = applyMergePatch(rows[0].data, patch);
        const problem = checkDocumentData(data, opts);
        if (problem?.kind === "too_large")
          return { kind: "too_large", actual: problem.actual };
        if (problem) return { kind: "invalid" };
        const updated = await client.query<DocumentRow>(
          `UPDATE documents SET data = $4::jsonb, updated_at = $5
           WHERE site_id = $1 AND collection = $2 AND id = $3
           RETURNING *`,
          [scope.siteId, collection, id, JSON.stringify(data), opts.now],
        );
        return {
          kind: "updated",
          document: toDocument<T>(updated.rows[0]!),
        };
      });
    },

    deleteDocument(scope, collection, id) {
      return scoped(scope, async (client) => {
        await lockSite(client, scope.siteId);
        const { rowCount } = await client.query(
          "DELETE FROM documents WHERE site_id = $1 AND collection = $2 AND id = $3",
          [scope.siteId, collection, id],
        );
        if (!rowCount) return false;
        await client.query(
          "UPDATE collections SET document_count = document_count - 1 WHERE site_id = $1 AND name = $2",
          [scope.siteId, collection],
        );
        await client.query(
          "DELETE FROM collections WHERE site_id = $1 AND name = $2 AND document_count = 0",
          [scope.siteId, collection],
        );
        return true;
      });
    },

    listCollections(scope) {
      return scoped(scope, async (client) => {
        const { rows } = await client.query<{
          name: string;
          document_count: number;
        }>(
          "SELECT name, document_count FROM collections WHERE site_id = $1 ORDER BY name",
          [scope.siteId],
        );
        return rows.map((r) => ({
          name: r.name,
          documentCount: r.document_count,
        }));
      });
    },

    createFile(scope, file, { maxSiteBytes, maxFiles }) {
      return scoped(scope, async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('dropsite files ' || $1, 0))",
          [scope.siteId],
        );
        const { rows } = await client.query<{ count: string; bytes: string }>(
          "SELECT count(*) AS count, coalesce(sum(size), 0) AS bytes FROM files WHERE site_id = $1",
          [scope.siteId],
        );
        if (Number(rows[0]!.count) >= maxFiles)
          return {
            kind: "quota_exceeded",
            limit: "maxFilesPerSite",
            max: maxFiles,
          };
        if (Number(rows[0]!.bytes) + file.size > maxSiteBytes)
          return {
            kind: "quota_exceeded",
            limit: "maxSiteUploadBytes",
            max: maxSiteBytes,
          };
        const inserted = await client.query<FileRow>(
          `INSERT INTO files (site_id, id, site, name, size, content_type, sha256, owner_id, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
           RETURNING ${FILE_COLUMNS}`,
          [
            scope.siteId,
            file.id,
            file.site,
            file.name,
            file.size,
            file.contentType,
            file.sha256,
            file.ownerId,
            file.createdAt,
          ],
        );
        return { kind: "created", file: toFile(inserted.rows[0]!) };
      });
    },

    getFile(scope, id) {
      return scoped(scope, async (client) => {
        const { rows } = await client.query<FileRow>(
          `SELECT ${FILE_COLUMNS} FROM files WHERE site_id = $1 AND id = $2`,
          [scope.siteId, id],
        );
        return rows[0] ? toFile(rows[0]) : null;
      });
    },

    async listFiles(scope, page) {
      const after = page.cursor ? decodeCursor(page.cursor) : null;
      return scoped(scope, async (client) => {
        const params: unknown[] = [scope.siteId];
        let where = "site_id = $1 AND status = 'ready'";
        if (page.ownerId !== undefined) {
          params.push(page.ownerId);
          where += ` AND owner_id = $${params.length}`;
        }
        if (after) {
          params.push(after.createdAt, after.id);
          where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::text)`;
        }
        params.push(page.limit + 1);
        const { rows } = await client.query<FileRow>(
          `SELECT ${FILE_COLUMNS} FROM files WHERE ${where}
           ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
          params,
        );
        const items = rows.slice(0, page.limit).map(toFile);
        const last = items.at(-1);
        return rows.length > page.limit && last
          ? {
              items,
              nextCursor: encodeCursor({
                createdAt: last.createdAt,
                id: last.id,
              }),
            }
          : { items };
      });
    },

    markFileReady(scope, id) {
      return scoped(scope, async (client) => {
        const { rows } = await client.query<FileRow>(
          `UPDATE files SET status = 'ready' WHERE site_id = $1 AND id = $2
           RETURNING ${FILE_COLUMNS}`,
          [scope.siteId, id],
        );
        return rows[0] ? toFile(rows[0]) : null;
      });
    },

    deleteFileRecord(scope, id) {
      return scoped(scope, async (client) => {
        const { rowCount } = await client.query(
          "DELETE FROM files WHERE site_id = $1 AND id = $2",
          [scope.siteId, id],
        );
        return (rowCount ?? 0) > 0;
      });
    },

    async expirePendingFiles({ before }) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE dropsite_maintenance");
        const { rows } = await client.query<{
          site_id: string;
          site: string;
          id: string;
        }>(
          "DELETE FROM files WHERE status = 'pending' AND created_at < $1 RETURNING site_id, site, id",
          [before],
        );
        await client.query("COMMIT");
        return rows.map((r) => ({ siteId: r.site_id, site: r.site, id: r.id }));
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    deleteSiteData(siteId) {
      return scoped(
        { siteId, userId: null, isSiteOwner: true },
        async (client) => {
          await lockSite(client, siteId);
          await client.query("DELETE FROM documents WHERE site_id = $1", [
            siteId,
          ]);
          await client.query("DELETE FROM collections WHERE site_id = $1", [
            siteId,
          ]);
          await client.query("DELETE FROM files WHERE site_id = $1", [siteId]);
        },
      );
    },
  };
}
