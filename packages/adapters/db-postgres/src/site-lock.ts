import pg from "pg";
import { createKeyedMutex, type SiteLock } from "@dropsite/server";
import { createPool } from "./pool.js";

/** First key of the advisory locks, so site names never meet other locks. */
const SITE_LOCK_SPACE = 4_712_004;

export interface PostgresSiteLockOptions {
  /** A `postgres://` connection string. */
  connectionString: string;
  poolConfig?: pg.PoolConfig;
}

export interface PostgresSiteLock {
  run: SiteLock;
  close(): Promise<void>;
}

/**
 * A `SiteLock` shared by every server instance on one database
 * (spec/milestone-3/api.md#runtime): a transaction-scoped advisory lock, held
 * in a transaction of its own for the length of the operation, so it works
 * behind a transaction pooler. It has its own pool: an operation holding the
 * lock never waits for a connection the lock itself occupies.
 */
export function createPostgresSiteLock(
  options: PostgresSiteLockOptions,
): PostgresSiteLock {
  const pool = createPool({
    connectionString: options.connectionString,
    ...options.poolConfig,
  });
  // Within one process, waiters queue here instead of holding connections.
  const local = createKeyedMutex();

  return {
    run: (site, fn) =>
      local(site, async () => {
        const client = await pool.connect();
        // A connection lost while held must not end the process.
        const ignore = () => {};
        client.on("error", ignore);
        let broken = false;
        try {
          await client.query("BEGIN");
          await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
            SITE_LOCK_SPACE,
            site,
          ]);
          return await fn();
        } finally {
          // Ending the transaction releases the lock; nothing was written.
          await client.query("ROLLBACK").catch(() => {
            broken = true;
          });
          client.removeListener("error", ignore);
          client.release(broken);
        }
      }),
    close: () => pool.end(),
  };
}
