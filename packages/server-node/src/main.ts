import { serve } from "@hono/node-server";
import {
  createApi,
  ConfigError,
  createJsonLogger,
  loadConfig,
  type Config,
  type SiteStorage,
} from "@dropsite/server";
import { createPostgresRegistry } from "@dropsite/adapter-db-postgres";
import { ADMIN_USAGE, runAdmin } from "./admin.js";

/**
 * Until storage-fs is wired in (issue #7), nothing can be deployed, so there
 * are no files to serve or remove.
 */
const noStorageYet: SiteStorage = {
  listLiveFiles: async () => [],
  signUpload: () => Promise.reject(new Error("storage-fs is not wired in yet")),
  listStagedBlobs: async () => [],
  activate: () => Promise.reject(new Error("storage-fs is not wired in yet")),
  discardStaging: async () => {},
  removeSite: async () => {},
};

/**
 * Entry point of `dropsite-server`: `serve` (the default) or an admin
 * command. Refuses to start, with a message naming the setting, when the
 * configuration is unsafe (spec/milestone-1/docker.md).
 */
async function main(argv: string[]): Promise<number> {
  const command = argv[0] ?? "serve";
  if (command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(ADMIN_USAGE);
    return 0;
  }

  if (command !== "serve") {
    const databaseUrl = process.env.DATABASE_URL?.trim();
    if (!databaseUrl) {
      process.stderr.write("dropsite-server: DATABASE_URL is not set.\n");
      return 1;
    }
    const registry = createPostgresRegistry({ connectionString: databaseUrl });
    try {
      await registry.migrate();
      return await runAdmin(argv, registry, {
        stdout: (t) => process.stdout.write(t),
        stderr: (t) => process.stderr.write(t),
      });
    } finally {
      await registry.close();
    }
  }

  let config: Config;
  try {
    config = loadConfig(process.env);
    if (!config.databaseUrl) throw new ConfigError("DATABASE_URL is not set.");
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`dropsite-server: ${error.message}\n`);
      return 1;
    }
    throw error;
  }

  const logger = createJsonLogger();
  const registry = createPostgresRegistry({
    connectionString: config.databaseUrl,
  });
  await registry.migrate();
  const app = createApi({ config, registry, storage: noStorageYet, logger });
  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    logger.info("listening", {
      port: info.port,
      apiBaseUrl: config.apiBaseUrl,
    });
  });

  await new Promise<void>((resolve) => {
    const shutdown = () => server.close(() => resolve());
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  });
  await registry.close();
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(
      `dropsite-server: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  },
);
