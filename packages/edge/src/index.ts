/**
 * Edge routing logic (placeholder).
 *
 * Given the request Host, returns the storage path for a site, or null when
 * the name is invalid or reserved. The CloudFront Function, Workers and Caddy
 * variants will share this logic.
 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  // Built-in list from spec/milestone-1/naming-and-ownership.md.
  "abuse",
  "admin",
  "api",
  "app",
  "assets",
  "auth",
  "cdn",
  "dashboard",
  "docs",
  "dropsite",
  "ftp",
  "help",
  "login",
  "mail",
  "panel",
  "root",
  "security",
  "smtp",
  "static",
  "status",
  "support",
  "www",
]);

/** 3 to 63 characters, lowercase letters, digits and single inner hyphens. */
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidSiteName(name: string): boolean {
  return name.length >= 3 && name.length <= 63 && NAME_PATTERN.test(name);
}

export function resolveSitePath(
  host: string,
  baseDomain: string,
  uri: string,
): string | null {
  const suffix = `.${baseDomain}`;
  if (!host.endsWith(suffix)) return null;
  const name = host.slice(0, -suffix.length);
  if (!isValidSiteName(name) || RESERVED_NAMES.has(name)) return null;
  const path = uri.endsWith("/") ? `${uri}index.html` : uri;
  return `/sites/${name}${path}`;
}
