import { createApp, type ApiApp, type HealthCheck } from "./app.js";
import { bearerAuth } from "./auth.js";
import { siteCors } from "./cors.js";
import type { Config } from "./config.js";
import { silentLogger, type Logger } from "./logger.js";
import type {
  AI,
  Auth,
  Database,
  Realtime,
  Registry,
  SiteLock,
  SiteStorage,
} from "./ports.js";
import { platformRoutes } from "./routes/platform.js";
import { createKeyedMutex } from "./mutex.js";
import { createRateLimiter } from "./rate-limit.js";
import { accessRoutes } from "./routes/access.js";
import { createPublisher } from "./realtime.js";
import { aiRoutes } from "./routes/ai.js";
import { realtimeRoutes } from "./routes/realtime.js";
import { deployRoutes } from "./routes/deploys.js";
import { documentRoutes } from "./routes/documents.js";
import { fileRoutes } from "./routes/files.js";
import { meRoutes } from "./routes/me.js";
import { siteRoutes } from "./routes/sites.js";
import { siteSignInRoutes } from "./routes/site-sign-in.js";
import { createSiteAuth } from "./site-auth.js";
import { tokenRoutes } from "./routes/tokens.js";
import { uploadRoutes } from "./routes/uploads.js";

export interface ApiDependencies {
  config: Config;
  registry: Registry;
  storage: SiteStorage;
  /** Users and sign-in on the API host (milestone 2). */
  auth: Auth;
  /** Per-site documents and file records (milestone 2). */
  database: Database;
  /**
   * The AI provider of `config.ai` (milestone 4). Without both, the AI
   * operations answer `503 ai_not_configured`.
   */
  ai?: AI;
  /**
   * Live updates (milestone 4). Without it, or with `config.realtime` off,
   * tickets and publishing answer `503 realtime_unavailable`.
   */
  realtime?: Realtime;
  /**
   * Serializes changes to one site. The default holds within this process;
   * deployments with several instances pass a shared one.
   */
  siteLock?: SiteLock;
  /** The browser SDK (`@dropsite/sdk` dist/sdk.js) served at `/_ds/sdk.js`. */
  sdkScript?: string;
  logger?: Logger;
  /** Current time. Tests pass a controllable clock. */
  clock?: () => Date;
  /**
   * Whether `/healthz` checks the database. A database that suspends when
   * idle must not be woken by an uptime monitor.
   */
  databaseHealthChecks?: boolean;
  /** Checks for `/healthz` beyond the registry's `ping`. */
  extraHealthChecks?: HealthCheck[];
}

/** The API: `createApp` plus the platform pages, authentication and the `/v1` routes. */
export function createApi(deps: ApiDependencies): ApiApp {
  const clock = deps.clock ?? (() => new Date());
  const logger = deps.logger ?? silentLogger;
  const siteLock = deps.siteLock ?? createKeyedMutex();
  const rateLimits = createRateLimiter(deps.registry, deps.config, clock);
  const siteAuth = createSiteAuth(deps.config);
  const realtime = deps.config.realtime ? deps.realtime : undefined;
  const publisher = createPublisher({
    realtime,
    registry: deps.registry,
    logger,
  });
  return createApp({
    config: deps.config,
    logger,
    healthChecks: [
      ...(deps.databaseHealthChecks === false
        ? []
        : [
            () => deps.registry.ping(),
            () => deps.auth.ping(),
            () => deps.database.ping(),
          ]),
      ...(deps.extraHealthChecks ?? []),
    ],
    platform: (app) => {
      siteSignInRoutes(app, {
        config: deps.config,
        auth: deps.auth,
        registry: deps.registry,
        siteAuth,
        clock,
        database: deps.database,
        storage: deps.storage,
        sdkScript: deps.sdkScript,
      });
      platformRoutes(app, {
        config: deps.config,
        auth: deps.auth,
        registry: deps.registry,
        clock,
        rateLimits,
      });
    },
    routes: (api) => {
      api.use("*", siteCors(deps.config));
      api.use(
        "*",
        bearerAuth(deps.registry, deps.auth, clock, {
          cliIdleDays: deps.config.limits.cliTokenIdleDays,
          siteAuth,
        }),
      );
      uploadRoutes(api, {
        config: deps.config,
        registry: deps.registry,
        database: deps.database,
        storage: deps.storage,
        clock,
      });
      meRoutes(api, rateLimits, deps.config);
      tokenRoutes(api, {
        config: deps.config,
        registry: deps.registry,
        auth: deps.auth,
        clock,
        rateLimits,
      });
      const routeDeps = {
        config: deps.config,
        registry: deps.registry,
        database: deps.database,
        storage: deps.storage,
        clock,
        logger,
        siteLock,
        rateLimits,
        publisher,
      };
      siteRoutes(api, routeDeps);
      deployRoutes(api, routeDeps);
      accessRoutes(api, routeDeps);
      documentRoutes(api, routeDeps);
      fileRoutes(api, routeDeps);
      aiRoutes(api, { ...routeDeps, ai: deps.ai });
      realtimeRoutes(api, { ...routeDeps, realtime });
    },
  });
}
