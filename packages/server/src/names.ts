/**
 * Site name rules (spec/milestone-1/naming-and-ownership.md).
 */

/** Names nobody can claim. Operators can add more with DROPSITE_RESERVED_NAMES. */
export const BUILT_IN_RESERVED_NAMES: ReadonlySet<string> = new Set([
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

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 3 to 63 characters, lowercase letters, digits and single inner hyphens. Never normalized. */
export function isValidSiteName(name: string): boolean {
  return name.length >= 3 && name.length <= 63 && NAME_PATTERN.test(name);
}

export function isReservedName(
  name: string,
  extraReserved: readonly string[] = [],
): boolean {
  return BUILT_IN_RESERVED_NAMES.has(name) || extraReserved.includes(name);
}

/** `<scheme>://<name>.<appsDomain>[:<port>]/`, with the API origin's scheme and port. */
export function siteUrl(
  name: string,
  apiOrigin: string,
  appsDomain: string,
): string {
  const origin = new URL(apiOrigin);
  const port = origin.port ? `:${origin.port}` : "";
  return `${origin.protocol}//${name}.${appsDomain}${port}/`;
}
