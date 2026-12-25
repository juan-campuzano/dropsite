/**
 * Minimal structured logger. Writes one JSON object per line.
 *
 * The server MUST NOT log access tokens, upload tokens or `Authorization`
 * headers (spec/milestone-1/authentication.md). Request logs therefore carry
 * only the method, a redacted path, the status and the request id: never
 * headers, query strings or bodies.
 */
export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export function createJsonLogger(
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Logger {
  const log = (
    level: string,
    event: string,
    fields: Record<string, unknown> = {},
  ) => {
    write(
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        event,
        ...fields,
      }),
    );
  };
  return {
    info: (event, fields) => log("info", event, fields),
    error: (event, fields) => log("error", event, fields),
  };
}

export const silentLogger: Logger = { info() {}, error() {} };

/**
 * Path safe to log: the upload token in `/v1/uploads/<token>` is a credential,
 * so it is replaced. The query string is never part of the result.
 */
export function redactPath(path: string): string {
  return path
    .replace(/^(\/v1\/uploads\/)[^/]+/, "$1[redacted]")
    .replace(/^(\/auth\/reset-password\/)[^/]+/, "$1[redacted]");
}
