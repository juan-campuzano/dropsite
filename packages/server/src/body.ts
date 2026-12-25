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

/**
 * Reads the request body as JSON, enforcing the body size limit.
 *
 * Route handlers call this after authentication, ownership and rate limits,
 * so errors come out in the order of spec/milestone-1/limits-and-errors.md.
 * The body is never read past `maxBytes` (plus one chunk).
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
      await reader.cancel().catch(() => {});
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
