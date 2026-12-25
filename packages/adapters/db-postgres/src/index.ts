import type { Database } from "@dropsite/server";

export { createPostgresRegistry } from "./registry.js";
export type { PostgresRegistry, PostgresRegistryOptions } from "./registry.js";
export { MIGRATIONS } from "./migrations.js";

/** Per-site document database on Postgres (milestone 2). Not implemented yet. */
export function createDbPostgresAdapter(
  _options: Record<string, unknown> = {},
): Database {
  throw new Error(
    "@dropsite/adapter-db-postgres: the Database port arrives in milestone 2",
  );
}
