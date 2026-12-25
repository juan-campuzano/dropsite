import type { Database } from "@dropsite/server";

/** Database adapter for Postgres over a direct connection. Not implemented yet. */
export function createDbPostgresAdapter(_options: Record<string, unknown> = {}): Database {
  throw new Error("@dropsite/adapter-db-postgres: not implemented yet");
}
