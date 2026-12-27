import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createRequire as makeRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import {
  createApi,
  createEdgeCheckApp,
  expirePendingFiles,
  ConfigError,
  createJsonLogger,
  createRealtimeTickets,
  deleteOldAiUsage,
  loadConfig,
  type Config,
} from "@dropsite/server";
import { randomBytes } from "node:crypto";
import pg from "pg";
import {
  createPostgresDatabase,
  createPostgresRegistry,
} from "@dropsite/adapter-db-postgres";
import {
  createBetterAuthAdapter,
  createSmtpMailer,
} from "@dropsite/adapter-auth-better-auth";
import { createStorageFsAdapter } from "@dropsite/adapter-storage-fs";
import { createAiOpenaiCompatibleAdapter } from "@dropsite/adapter-ai-openai-compatible";
import { createRealtimeWsAdapter } from "@dropsite/adapter-realtime-ws";
import { ADMIN_USAGE, runAdmin } from "./admin.js";
import { syncVisibilityMarkers } from "./markers.js";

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
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
    try {
      await registry.migrate();
      // Admin commands manage users only: nothing they do is signed, so the
      // secret is only needed by the server itself.
      const auth = createBetterAuthAdapter({
        pool,
        config: {
          apiOrigin:
            process.env.DROPSITE_API_ORIGIN?.trim() ||
            "http://api.localhost:8080",
          authSecret:
            process.env.DROPSITE_AUTH_SECRET || randomBytes(32).toString("hex"),
          signup: "closed",
          oauth: { github: null, google: null },
          mail: null,
        },
      });
      return await runAdmin(
        argv,
        { registry, auth },
        {
          stdout: (t) => process.stdout.write(t),
          stderr: (t) => process.stderr.write(t),
          readLine: readFirstLine,
        },
      );
    } finally {
      await registry.close();
      await pool.end();
    }
  }

  let config: Config;
  try {
    config = loadConfig(process.env);
    if (!config.databaseUrl) throw new ConfigError("DATABASE_URL is not set.");
    if (config.ai?.provider === "bedrock")
      throw new ConfigError(
        "DROPSITE_AI_PROVIDER=bedrock runs on AWS only. Use openai-compatible here.",
      );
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
    onPoolError: (error) =>
      logger.error("database_connection_lost", { message: error.message }),
  });
  await registry.migrate();
  const database = createPostgresDatabase({
    connectionString: config.databaseUrl,
    onPoolError: (error) =>
      logger.error("database_connection_lost", { message: error.message }),
  });
  const authPool = new pg.Pool({ connectionString: config.databaseUrl });
  authPool.on("error", (error) =>
    logger.error("database_connection_lost", { message: error.message }),
  );
  const auth = createBetterAuthAdapter({
    pool: authPool,
    config,
    mailer: config.mail
      ? createSmtpMailer(config.mail.smtpUrl, config.mail.from)
      : undefined,
  });
  const storage = createStorageFsAdapter({
    root: process.env.DROPSITE_SITES_DIR?.trim() || "/srv/sites",
    uploadSecret: config.uploadSecret,
    apiBaseUrl: config.apiBaseUrl,
  });
  await storage.ping();
  await syncVisibilityMarkers(registry, storage, logger);
  const sdkScript = await loadSdkScript();
  if (sdkScript === undefined)
    logger.error("sdk_script_missing", {
      message:
        "Build @dropsite/sdk (dist/sdk.js); /_ds/sdk.js answers 404 until then.",
    });
  const ai =
    config.ai?.provider === "openai-compatible"
      ? createAiOpenaiCompatibleAdapter(config.ai)
      : undefined;
  const tickets = createRealtimeTickets(config.authSecret);
  const realtime = config.realtime
    ? createRealtimeWsAdapter({
        apiOrigin: config.apiOrigin,
        verify: (ticket) => tickets.verify(ticket, new Date()),
      })
    : undefined;
  const app = createApi({
    ai,
    realtime,
    config,
    registry,
    auth,
    database,
    storage,
    sdkScript,
    logger,
    extraHealthChecks: [() => storage.ping()],
  });
  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    logger.info("listening", {
      port: info.port,
      apiBaseUrl: config.apiBaseUrl,
    });
  });
  realtime?.attach(server as Server);
  // The edge-check endpoint, on its own port that only the edge can reach
  // (spec/milestone-2/docker.md). The public API never serves it.
  const edgeCheck = createEdgeCheckApp({ config, registry, auth, logger });
  const internal = serve(
    { fetch: edgeCheck.fetch, port: config.internalPort },
    (info) => logger.info("listening_internal", { port: info.port }),
  );

  // Pending user files that were never completed expire after an hour
  // (spec/milestone-2/files.md); creating a file also sweeps them.
  const sweep = setInterval(
    () => {
      expirePendingFiles({ config, database, storage, clock: () => new Date() })
        .then((count) => {
          if (count > 0) logger.info("pending_files_expired", { count });
        })
        .catch((error: Error) =>
          logger.error("pending_files_expiry_failed", {
            message: error.message,
          }),
        );
    },
    5 * 60 * 1000,
  );
  sweep.unref();
  const daily = setInterval(
    () => {
      deleteOldAiUsage(registry, new Date()).catch((error: Error) =>
        logger.error("ai_usage_cleanup_failed", { message: error.message }),
      );
    },
    24 * 60 * 60 * 1000,
  );
  daily.unref();

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      clearInterval(sweep);
      clearInterval(daily);
      internal.close();
      // Open sockets would keep the server from closing.
      realtime?.close();
      server.close(() => resolve());
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  });
  await storage.idle();
  await registry.close();
  await database.close();
  await authPool.end();
  return 0;
}

/**
 * The browser SDK served at /_ds/sdk.js: `sdk.js` next to the bundled
 * main.js (the Docker image), or the built `@dropsite/sdk` package in the
 * repository.
 */
async function loadSdkScript(): Promise<string | undefined> {
  const candidates = [new URL("./sdk.js", import.meta.url)];
  try {
    const pkg = makeRequire(import.meta.url).resolve(
      "@dropsite/sdk/package.json",
    );
    candidates.push(pathToFileURL(path.join(path.dirname(pkg), "dist/sdk.js")));
  } catch {
    // not in the repository
  }
  for (const candidate of candidates) {
    try {
      return await readFile(candidate, "utf8");
    } catch {
      // try the next one
    }
  }
  return undefined;
}

/** The first line of stdin, or "" when stdin is empty or a terminal. */
async function readFirstLine(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let data = "";
  for await (const chunk of process.stdin) {
    data += String(chunk);
    if (data.includes("\n")) break;
  }
  return data.split(/\r?\n/)[0] ?? "";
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
