import { randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Config } from "./config.js";
import { ApiError, DependencyUnavailableError } from "./errors.js";
import { redactPath, silentLogger, type Logger } from "./logger.js";
import type { User } from "./ports.js";

export interface AppEnv {
  Variables: {
    requestId: string;
    /** The authenticated caller, set by the auth middleware. */
    user: User;
    /** Identifies the caller's access token for rate limits: a prefix of its hash, never the token. */
    tokenId: string;
    /**
     * The token that authenticated the request: an account token's stored
     * record id and kind, or a site token (which has no record) with its site.
     */
    token:
      | { id: string; kind: "pat" | "cli" | "app" }
      | { id: null; kind: "site"; site: string; siteId: string };
  };
}

export type ApiApp = Hono<AppEnv>;

/** A dependency check for `GET /healthz`. Resolves when the dependency is reachable. */
export type HealthCheck = () => Promise<void>;

export interface AppOptions {
  config: Config;
  logger?: Logger;
  /** Checks run by `GET /healthz` (database, sites volume). */
  healthChecks?: HealthCheck[];
  /** Registers the routes under `/v1`. */
  routes?: (api: ApiApp) => void;
  /** Registers routes outside `/v1`: the platform pages and `/auth/` (milestone 2). */
  platform?: (app: ApiApp) => void;
  /** Milliseconds a health check may take before it counts as failed. */
  healthTimeoutMs?: number;
}

export function newRequestId(): string {
  return `req_${randomBytes(15).toString("base64url")}`;
}

export function errorResponse(c: Context<AppEnv>, error: ApiError): Response {
  // Headers go through c.json: changing response.headers afterwards works in
  // app.request() but is lost by @hono/node-server's fast response path.
  return c.json(error.toBody(c.get("requestId")), error.status, error.headers);
}

function routePattern(path: string): RegExp {
  const source = path
    .split("/")
    .map((segment) =>
      segment.startsWith(":")
        ? "[^/]+"
        : segment === "*"
          ? ".*"
          : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("/");
  return new RegExp(`^${source}/?$`);
}

/** Methods registered for paths matching `path`, for `405` and `Allow`. */
function allowedMethods(app: ApiApp, path: string): string[] {
  const methods = new Set<string>();
  for (const route of app.routes) {
    if (route.method === "ALL") continue;
    if (routePattern(route.path).test(path)) methods.add(route.method);
  }
  if (methods.has("GET")) methods.add("HEAD");
  return [...methods].sort();
}

async function withTimeout(check: HealthCheck, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("health check timed out")),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds the dropsite API app: request ids, the error format, `no-store`,
 * `404 not_found`, `405 method_not_allowed` and `GET /healthz`. Routes under
 * `/v1` are added by `options.routes`.
 */
export function createApp(options: AppOptions): ApiApp {
  const logger = options.logger ?? silentLogger;
  const healthChecks = options.healthChecks ?? [];
  const healthTimeoutMs = options.healthTimeoutMs ?? 2000;
  const app: ApiApp = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const requestId = newRequestId();
    const started = performance.now();
    c.set("requestId", requestId);
    await next();
    c.header("X-Request-Id", requestId);
    // Everything is no-store unless a route chose otherwise (user files).
    if (!c.res.headers.has("Cache-Control"))
      c.header("Cache-Control", "no-store");
    logger.info("request", {
      requestId,
      method: c.req.method,
      path: redactPath(c.req.path),
      status: c.res.status,
      durationMs: Math.round(performance.now() - started),
    });
  });

  app.get("/healthz", async (c) => {
    const results = await Promise.allSettled(
      healthChecks.map((check) => withTimeout(check, healthTimeoutMs)),
    );
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length > 0) {
      logger.error("health_check_failed", {
        requestId: c.get("requestId"),
        failures: failed.length,
      });
      return c.json({ status: "unavailable" }, 503);
    }
    return c.json({ status: "ok" }, 200);
  });

  options.platform?.(app);

  const api: ApiApp = new Hono<AppEnv>();
  options.routes?.(api);
  app.route("/v1", api);

  app.notFound((c) => {
    const allow = allowedMethods(app, c.req.path);
    if (allow.length > 0) {
      return errorResponse(
        c,
        new ApiError(
          "method_not_allowed",
          `${c.req.method} is not allowed here. Allowed: ${allow.join(", ")}.`,
          { headers: { Allow: allow.join(", ") } },
        ),
      );
    }
    return errorResponse(c, new ApiError("not_found", "No such route."));
  });

  app.onError((err, c) => {
    if (err instanceof ApiError) return errorResponse(c, err);
    if (err instanceof DependencyUnavailableError) {
      logger.error("dependency_unavailable", {
        requestId: c.get("requestId"),
        message: err.cause instanceof Error ? err.cause.message : undefined,
      });
      return errorResponse(
        c,
        new ApiError(
          "service_unavailable",
          "The service is temporarily unavailable. Try again later.",
          { headers: { "Retry-After": "60" } },
        ),
      );
    }
    if (err instanceof HTTPException && err.status === 413) {
      return errorResponse(
        c,
        new ApiError("payload_too_large", "The request body is too large."),
      );
    }
    logger.error("internal_error", {
      requestId: c.get("requestId"),
      error: err instanceof Error ? err.name : "unknown",
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    return errorResponse(
      c,
      new ApiError("internal_error", "Something went wrong on the server."),
    );
  });

  return app;
}
