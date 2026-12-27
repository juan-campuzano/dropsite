/**
 * Requests that reach the server through an edge which is not the only way to
 * it, such as CloudFront in front of a function URL
 * (spec/milestone-3/edge.md#protecting-the-origins). The edge proves itself
 * with a secret header, and only then are the viewer's host and address it
 * passes on believed.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export const ORIGIN_SECRET_HEADER = "x-dropsite-origin-secret";
/** The viewer's `Host`, set by the edge in front of site origins. */
export const EDGE_HOST_HEADER = "x-dropsite-host";
/** The viewer's address, set by the edge. */
export const EDGE_CLIENT_IP_HEADER = "x-dropsite-client-ip";

export interface EdgeOptions {
  originSecret: string;
  /** The API's public origin: the host of requests that carry no viewer host. */
  apiOrigin: string;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * The request as the viewer sent it to the edge: its URL has the public scheme
 * and host, and `x-forwarded-for` holds the viewer's address alone. Null when
 * the request does not carry the edge's secret, which the caller answers with
 * `403`.
 */
export function requestFromEdge(
  request: Request,
  options: EdgeOptions,
): Request | null {
  const secret = request.headers.get(ORIGIN_SECRET_HEADER);
  if (
    !options.originSecret ||
    secret === null ||
    !timingSafeEqual(digest(secret), digest(options.originSecret))
  )
    return null;

  const api = new URL(options.apiOrigin);
  const host = request.headers.get(EDGE_HOST_HEADER) || api.host;
  const incoming = new URL(request.url);
  let url: URL;
  try {
    url = new URL(`${api.protocol}//${host}`);
  } catch {
    return null;
  }
  url.pathname = incoming.pathname;
  url.search = incoming.search;

  const headers = new Headers(request.headers);
  const clientIp = headers.get(EDGE_CLIENT_IP_HEADER);
  for (const name of [
    ORIGIN_SECRET_HEADER,
    EDGE_HOST_HEADER,
    EDGE_CLIENT_IP_HEADER,
    "x-forwarded-for",
    "x-forwarded-host",
  ])
    headers.delete(name);
  headers.set("host", url.host);
  if (clientIp) headers.set("x-forwarded-for", clientIp);

  return new Request(url, {
    method: request.method,
    headers,
    body: request.body,
    signal: request.signal,
    // Required by Node to pass a stream on as a body.
    duplex: "half",
  } as RequestInit & { duplex: "half" });
}
