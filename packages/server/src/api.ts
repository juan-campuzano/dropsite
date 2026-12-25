import { createApp, type ApiApp, type HealthCheck } from "./app.js";
import { bearerAuth } from "./auth.js";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import type { Registry } from "./ports.js";
import { meRoutes } from "./routes/me.js";

export interface ApiDependencies {
  config: Config;
  registry: Registry;
  logger?: Logger;
  /** Current time. Tests pass a controllable clock. */
  clock?: () => Date;
  /** Checks for `/healthz` beyond the registry's `ping`. */
  extraHealthChecks?: HealthCheck[];
}

/** The milestone 1 API: `createApp` plus authentication and the `/v1` routes. */
export function createApi(deps: ApiDependencies): ApiApp {
  const clock = deps.clock ?? (() => new Date());
  return createApp({
    config: deps.config,
    logger: deps.logger,
    healthChecks: [
      () => deps.registry.ping(),
      ...(deps.extraHealthChecks ?? []),
    ],
    routes: (api) => {
      api.use("*", bearerAuth(deps.registry, clock));
      meRoutes(api);
    },
  });
}
