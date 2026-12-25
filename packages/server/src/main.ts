import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { createJsonLogger } from "./logger.js";

/**
 * Entry point of `dropsite-server`. Refuses to start, with a message naming
 * the setting, when the configuration is unsafe (spec/milestone-1/docker.md).
 */
function main(): void {
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`dropsite-server: ${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const logger = createJsonLogger();
  const app = createApp({ config, logger });
  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    logger.info("listening", {
      port: info.port,
      apiBaseUrl: config.apiBaseUrl,
    });
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main();
