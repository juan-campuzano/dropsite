import { config } from "./config.js";
import { validateResponse } from "./openapi.js";

export interface ApiResponse<T = any> {
  status: number;
  headers: Headers;
  body: T;
}

/**
 * Calls the API and validates the answer against spec/openapi.yaml. A
 * response that breaks the contract fails the test even if its assertions
 * would pass.
 */
export async function api<T = any>(
  method: string,
  path: string,
  options: {
    token?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body: string | undefined = options.rawBody;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${config.apiUrl}${path}`, { method, headers, body });
  const text = await res.text();
  const parsed = text === "" ? undefined : (JSON.parse(text) as T);
  validateResponse(method, path, res.status, res.headers, parsed);
  return { status: res.status, headers: res.headers, body: parsed as T };
}

/** Sends a blob to an upload URL exactly as the create response says. */
export async function upload(
  u: { url: string; method: string; headers: Record<string, string> },
  content: string | Buffer,
): Promise<ApiResponse> {
  const body = typeof content === "string" ? content : new Uint8Array(content);
  const res = await fetch(u.url, {
    method: u.method,
    headers: u.headers,
    body,
  });
  const text = await res.text();
  const parsed = text === "" ? undefined : JSON.parse(text);
  const path = new URL(u.url).pathname.replace(
    new URL(config.apiUrl).pathname,
    "",
  );
  validateResponse(u.method, path, res.status, res.headers, parsed);
  return { status: res.status, headers: res.headers, body: parsed };
}
