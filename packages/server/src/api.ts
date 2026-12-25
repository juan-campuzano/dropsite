import { createApp, type ApiApp, type HealthCheck } from "./app.js";
import { bearerAuth } from "./auth.js";
import type { Config } from "./config.js";
import { silentLogger, type Logger } from "./logger.js";
import type { Registry, SiteStorage } from "./ports.js";
import { createKeyedMutex } from "./mutex.js";
import { createRateLimiter } from "./rate-limit.js";
import { deployRoutes } from "./routes/deploys.js";
import { meRoutes } from "./routes/me.js";
import { siteRoutes } from "./routes/sites.js";
import { uploadRoutes } from "./routes/uploads.js";

export interface ApiDependencies {
  config: Config;
  registry: Registry;
  storage: SiteStorage;
  logger?: Logger;
  /** Current time. Tests pass a controllable clock. */
  clock?: () => Date;
  /** Checks for `/healthz` beyond the registry's `ping`. */
  extraHealthChecks?: HealthCheck[];
}

/** The milestone 1 API: `createApp` plus authentication and the `/v1` routes. */
export function createApi(deps: ApiDependencies): ApiApp {
  const clock = deps.clock ?? (() => new Date());
  const logger = deps.logger ?? silentLogger;
  const siteMutex = createKeyedMutex();
  const rateLimits = createRateLimiter(deps.registry, deps.config, clock);
  return createApp({
    config: deps.config,
    logger,
    healthChecks: [
      () => deps.registry.ping(),
      ...(deps.extraHealthChecks ?? []),
    ],
    routes: (api) => {
      api.use(
        "*",
        bearerAuth(deps.registry, clock, {
          cliIdleDays: deps.config.limits.cliTokenIdleDays,
        }),
      );
      uploadRoutes(api, {
        registry: deps.registry,
        storage: deps.storage,
        clock,
      });
      meRoutes(api, rateLimits);
      const routeDeps = {
        config: deps.config,
        registry: deps.registry,
        storage: deps.storage,
        clock,
        logger,
        siteMutex,
        rateLimits,
      };
      siteRoutes(api, routeDeps);
      deployRoutes(api, routeDeps);
    },
  });
}
