import { ApiError, newRequestId, type Logger } from "@dropsite/server";
import type { AwsApp } from "./app.js";

/**
 * The app, built on the first call and kept; a failed start is tried again.
 * A start that fails answers 503: the streaming adapter would otherwise send
 * a bare body, which a function URL reports as success.
 */
export function lazyApp(start: () => Promise<AwsApp>, logger: Logger) {
  let started: Promise<AwsApp> | undefined;
  const app = () =>
    (started ??= start().catch((error: unknown) => {
      started = undefined;
      throw error;
    }));

  return {
    app,
    async fetch(request: Request): Promise<Response> {
      let running: AwsApp;
      try {
        running = await app();
      } catch (error) {
        const requestId = newRequestId();
        // The same event as a database that is down, so the alarm sees it.
        logger.error("dependency_unavailable", {
          requestId,
          message: error instanceof Error ? error.message : String(error),
        });
        const unavailable = new ApiError(
          "service_unavailable",
          "The service is temporarily unavailable. Try again later.",
        );
        return Response.json(unavailable.toBody(requestId), {
          status: unavailable.status,
          headers: { "Cache-Control": "no-store", "Retry-After": "60" },
        });
      }
      return running.fetch(request);
    },
  };
}
