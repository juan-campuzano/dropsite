import type { Context } from "hono";
import { ApiError } from "./errors.js";

function tooLarge(maxBytes: number, actual?: number): ApiError {
  const details: Record<string, unknown> = {
    limit: "maxRequestBodyBytes",
    max: maxBytes,
  };
  if (actual !== undefined) details.actual = actual;
  return new ApiError(
    "payload_too_large",
    `The request body is over the limit of ${maxBytes} bytes.`,
    { details },
  );
}

/** The most bytes of a refused request body that are read and dropped. */
export const MAX_DISCARD_BYTES = 64 * 1024 * 1024;

/**
 * Reads and drops what is left of a refused request body, in the background.
 *
 * Handlers stop processing a body at its limit, but bytes still in flight have
 * to leave the socket before the connection is reused. A body left unread, or
 * a socket closed with unread bytes (a TCP reset), makes a reverse proxy such
 * as Caddy answer the next request on that connection with 502. Past
 * `maxBytes` the body is cancelled and the connection is closed.
 *
 * Does nothing when the body is missing or locked: release the reader first.
 */
export function discardBody(
  body: ReadableStream<Uint8Array> | null | undefined,
  maxBytes = MAX_DISCARD_BYTES,
): void {
  if (!body || body.locked) return;
  const reader = body.getReader();
  void (async () => {
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return;
        }
      }
    } catch {
      // The client went away; nothing is left to drop.
    }
  })();
}

/**
 * Reads the request body as JSON, enforcing the body size limit.
 *
 * Route handlers call this after authentication, ownership and rate limits,
 * so errors come out in the order of spec/milestone-1/limits-and-errors.md.
 * The body is never kept or parsed past `maxBytes` (plus one chunk); the
 * rest of a refused body is dropped with discardBody.
 */
export async function readJsonBody(
  c: Context,
  maxBytes: number,
): Promise<unknown> {
  const declared = c.req.header("content-length");
  if (
    declared !== undefined &&
    /^\d+$/.test(declared) &&
    Number(declared) > maxBytes
  ) {
    discardBody(c.req.raw.body);
    throw tooLarge(maxBytes, Number(declared));
  }

  const body = c.req.raw.body;
  if (body === null) {
    throw new ApiError(
      "invalid_request",
      "The request body must be a JSON object.",
    );
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      // Stop reading here; the rest is dropped, never parsed or kept.
      reader.releaseLock();
      discardBody(body);
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(
    Buffer.concat(chunks),
  );
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(
      "invalid_request",
      "The request body is not valid JSON.",
    );
  }
}
