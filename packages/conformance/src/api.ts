import { config, either, onAws } from "./config.js";
import { edgeChanged } from "./transport.js";
import { validateResponse } from "./openapi.js";

export interface ApiResponse<T = any> {
  status: number;
  headers: Headers;
  body: T;
}

const isApiError = async (res: Response) =>
  typeof (await res.json().catch(() => undefined))?.error?.code === "string";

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
  const request = () =>
    fetch(`${config.apiUrl}${path}`, { method, headers, body });
  let res = await request();
  // Lambda throttles what exceeds the reserved concurrency before the API sees
  // it, so the request can be sent again. The API's own 429 has an error code.
  for (let attempt = 1; onAws && attempt <= 20; attempt++) {
    if (res.status !== 429 || (await isApiError(res.clone()))) break;
    await new Promise((resolve) => setTimeout(resolve, attempt * 100));
    res = await request();
  }
  // What changes the edge: claim, visibility and delete of a site, and finalize.
  if (
    method !== "GET" &&
    res.ok &&
    /^\/sites(\/[^/]+)?$|\/finalize$/.test(path)
  )
    edgeChanged();
  const text = await res.text();
  const parsed = text === "" ? undefined : (JSON.parse(text) as T);
  validateResponse(method, path, res.status, res.headers, parsed);
  return { status: res.status, headers: res.headers, body: parsed as T };
}

/** What a successful upload answers: the API says 204, S3 says 200. */
export const UPLOADED = either(204, 200);

/**
 * Sends a blob to an upload URL exactly as the create response says. On AWS
 * S3 answers instead of the API, so a refusal is its `<Code>`, as `error.code`.
 */
export async function upload(
  u: { url: string; method: string; headers: Record<string, string> },
  content: string | Buffer,
): Promise<ApiResponse> {
  const body = typeof content === "string" ? content : new Uint8Array(content);
  const headers = { ...u.headers };
  // fetch sets it from the body, as a browser does; S3 compares it with the
  // signed one.
  if (onAws) delete headers["content-length"];
  const res = await fetch(u.url, { method: u.method, headers, body });
  const text = await res.text();
  if (onAws) {
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
    return {
      status: res.status,
      headers: res.headers,
      body: code ? { error: { code } } : undefined,
    };
  }
  const parsed = text === "" ? undefined : JSON.parse(text);
  const path = new URL(u.url).pathname.replace(
    new URL(config.apiUrl).pathname,
    "",
  );
  validateResponse(u.method, path, res.status, res.headers, parsed);
  return { status: res.status, headers: res.headers, body: parsed };
}
