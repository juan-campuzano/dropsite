/**
 * Edge routing logic (placeholder).
 *
 * Given the request Host, returns the storage path for a site, or null when
 * the name is invalid or reserved. The CloudFront Function, Workers and Caddy
 * variants will share this logic.
 */
export const RESERVED_NAMES = new Set([
  "www",
  "api",
  "panel",
  "login",
  "admin",
  "status",
]);

const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function resolveSitePath(
  host: string,
  baseDomain: string,
  uri: string,
): string | null {
  const suffix = `.${baseDomain}`;
  if (!host.endsWith(suffix)) return null;
  const name = host.slice(0, -suffix.length);
  if (!NAME_PATTERN.test(name) || RESERVED_NAMES.has(name)) return null;
  const path = uri.endsWith("/") ? `${uri}index.html` : uri;
  return `/sites/${name}${path}`;
}
