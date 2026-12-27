/**
 * The dropsite API as it runs on AWS: the same Hono app as Docker, wired to
 * `storage-s3` and `db-postgres`, for several instances behind CloudFront
 * (spec/milestone-3/api.md).
 */
import { createAiBedrockAdapter } from "@dropsite/adapter-ai-bedrock";
import {
  createBetterAuthAdapter,
  createSmtpMailer,
} from "@dropsite/adapter-auth-better-auth";
import { createRealtimeAppsyncAdapter } from "@dropsite/adapter-realtime-appsync";
import {
  createPool,
  createPostgresDatabase,
  createPostgresRegistry,
  createPostgresSiteLock,
} from "@dropsite/adapter-db-postgres";
import {
  createStorageS3Adapter,
  type EdgeStore,
  type ObjectStore,
} from "@dropsite/adapter-storage-s3";
import {
  createApi,
  createJsonLogger,
  deriveKey,
  loadConfig,
  requestFromEdge,
  runMaintenance,
  type AI,
  type Config,
  type Logger,
  type Realtime,
} from "@dropsite/server";
import { required, type Env } from "./settings.js";

/** Connections one instance may hold, besides the one the site lock uses. */
const POOL_SIZE = 3;
/** Long enough for a suspended database to wake. */
const CONNECT_TIMEOUT_MS = 15_000;

export interface AwsAppOptions {
  env: Env;
  objects: ObjectStore;
  edge: EdgeStore;
  sdkScript?: string;
  logger?: Logger;
}

/** On AWS the model is Amazon Bedrock, reached with the function's role. */
function aiAdapter(config: Config): AI | undefined {
  if (!config.ai) return undefined;
  if (config.ai.provider !== "bedrock")
    throw new Error(
      `DROPSITE_AI_PROVIDER=${config.ai.provider} is for Docker. Use bedrock here.`,
    );
  return createAiBedrockAdapter({ model: config.ai.model });
}

/** The stack's AppSync Events API, reached with the function's role. */
function realtimeAdapter(env: Env): Realtime | undefined {
  const httpDomain = env.DROPSITE_APPSYNC_HTTP_DOMAIN?.trim();
  if (!httpDomain) return undefined;
  const region = required(env, "AWS_REGION");
  return createRealtimeAppsyncAdapter({
    httpDomain,
    realtimeDomain: required(env, "DROPSITE_APPSYNC_REALTIME_DOMAIN"),
    region,
    credentials: () => ({
      accessKeyId: required(env, "AWS_ACCESS_KEY_ID"),
      secretAccessKey: required(env, "AWS_SECRET_ACCESS_KEY"),
      sessionToken: env.AWS_SESSION_TOKEN,
    }),
  });
}

export interface AwsApp {
  /** Answers one request as CloudFront forwards it. */
  fetch(request: Request): Promise<Response>;
  /** The scheduled cleanup. */
  maintenance(): Promise<{ pendingFiles: number; deviceCodes: number }>;
  close(): Promise<void>;
}

/** The key the edge checks site sessions with, as it is stored for it. */
export const edgeSessionKey = (authSecret: string) =>
  deriveKey(authSecret, "dropsite site session v1").toString("base64url");

export function createAwsApp(options: AwsAppOptions): AwsApp {
  const logger = options.logger ?? createJsonLogger();
  const config = loadConfig(options.env);
  const originSecret = required(options.env, "DROPSITE_ORIGIN_SECRET");
  const connectionString = required(options.env, "DATABASE_URL");

  const pool = createPool({
    connectionString,
    max: POOL_SIZE,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  pool.on("error", (error) =>
    logger.error("database_connection_lost", { message: error.message }),
  );
  const registry = createPostgresRegistry({ pool });
  const database = createPostgresDatabase({ pool });
  const auth = createBetterAuthAdapter({
    pool,
    config,
    mailer: config.mail
      ? createSmtpMailer(config.mail.smtpUrl, config.mail.from)
      : undefined,
  });
  const lock = createPostgresSiteLock({
    connectionString,
    poolConfig: { max: 1, connectionTimeoutMillis: CONNECT_TIMEOUT_MS },
  });
  const storage = createStorageS3Adapter({
    objects: options.objects,
    edge: options.edge,
    sessionKey: edgeSessionKey(config.authSecret),
  });
  const api = createApi({
    config,
    registry,
    auth,
    database,
    storage,
    siteLock: lock.run,
    ai: aiAdapter(config),
    realtime: realtimeAdapter(options.env),
    sdkScript: options.sdkScript,
    logger,
    // `GET /healthz` must leave a suspended database asleep.
    databaseHealthChecks: false,
  });

  return {
    async fetch(request) {
      const forwarded = requestFromEdge(request, {
        originSecret,
        apiOrigin: config.apiOrigin,
      });
      // Only the edge may reach the function.
      return forwarded
        ? api.fetch(forwarded)
        : new Response(null, { status: 403 });
    },
    maintenance: () => runMaintenance({ config, registry, database, storage }),
    async close() {
      await Promise.all([pool.end(), lock.close()]);
    },
  };
}
