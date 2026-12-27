import pg from "pg";
import { DependencyUnavailableError } from "@dropsite/server";

/** An idle connection older than this is replaced instead of reused. */
export const DEFAULT_MAX_IDLE_MS = 60_000;

export interface PoolOptions extends pg.PoolConfig {
  maxIdleMs?: number;
  /** Wall clock in milliseconds, for tests. */
  clock?: () => number;
}

const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
]);

/**
 * Whether a failure to connect means the database cannot be used now:
 * connection errors, and the SQLSTATE classes 08 (connection), 53
 * (insufficient resources, which Neon answers when the compute allowance is
 * used up) and 57 (operator intervention). A wrong password or a missing
 * database is a configuration error and stays as it is.
 */
export function isUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    return CONNECTION_ERROR_CODES.has(code) || /^(08|53|57)/.test(code);
  }
  return /timeout exceeded when trying to connect|connection terminated/i.test(
    error.message,
  );
}

type ConnectCallback = (
  error: Error | undefined,
  client: pg.PoolClient | undefined,
  done: (release?: unknown) => void,
) => void;

/**
 * A `pg.Pool` for a database that may close connections under the process: a
 * managed database that suspends when idle, reached from a function that is
 * frozen between requests (spec/milestone-3/api.md#connections). Timers do not
 * run while frozen, so idleness is measured with the wall clock at checkout,
 * and a connection idle for longer than `maxIdleMs` is replaced. A connection
 * that cannot be opened because the database is unavailable throws
 * `DependencyUnavailableError`, which the API answers with `503`.
 */
class ResilientPool extends pg.Pool {
  readonly #idleSince = new WeakMap<pg.PoolClient, number>();
  readonly #maxIdleMs: number;
  readonly #clock: () => number;

  constructor({ maxIdleMs, clock, ...config }: PoolOptions) {
    super(config);
    this.#maxIdleMs = maxIdleMs ?? DEFAULT_MAX_IDLE_MS;
    this.#clock = clock ?? Date.now;
    this.on("release", (_error, client) => {
      this.#idleSince.set(client, this.#clock());
    });
  }

  // `Pool#query` calls this with a callback; everything else awaits it.
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<pg.PoolClient> | void {
    const checkout = this.#checkout();
    if (!callback) return checkout;
    checkout.then(
      (client) =>
        callback(undefined, client, (release) =>
          client.release(release as Error | boolean | undefined),
        ),
      (error: Error) => callback(error, undefined, () => {}),
    );
  }

  async #checkout(): Promise<pg.PoolClient> {
    for (;;) {
      let client: pg.PoolClient;
      try {
        client = await super.connect();
      } catch (error) {
        if (isUnavailable(error)) throw new DependencyUnavailableError(error);
        throw error;
      }
      const idleSince = this.#idleSince.get(client);
      if (
        idleSince === undefined ||
        this.#clock() - idleSince <= this.#maxIdleMs
      )
        return client;
      client.release(true);
    }
  }
}

export function createPool(options: PoolOptions): pg.Pool {
  const pool = new ResilientPool(options);
  // A closed idle connection is dropped by the pool; without a listener the
  // event would end the process. Callers add their own to log it.
  pool.on("error", () => {});
  return pool;
}
