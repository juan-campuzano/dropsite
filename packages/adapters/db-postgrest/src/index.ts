import type { Database } from "@dropsite/server";

/** Database adapter for a PostgREST-compatible Data API. Not implemented yet. */
export function createDbPostgrestAdapter(
  _options: Record<string, unknown> = {},
): Database {
  throw new Error("@dropsite/adapter-db-postgrest: not implemented yet");
}
