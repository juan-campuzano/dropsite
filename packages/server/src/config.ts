import { DEFAULT_LIMITS, type Limits } from "./limits.js";

/**
 * Server settings, read from `DROPSITE_*` environment variables
 * (spec/milestone-1/docker.md and limits-and-errors.md).
 */
export interface Config {
  /** Public origin of the API, without a trailing slash. */
  apiOrigin: string;
  /** `apiOrigin` + `/v1`. */
  apiBaseUrl: string;
  /** Sites are served at `<name>.<appsDomain>` with the API origin's scheme and port. */
  appsDomain: string;
  databaseUrl: string | undefined;
  /** Secret used to sign upload tokens. At least 32 bytes. */
  uploadSecret: string;
  /** Extra reserved names from `DROPSITE_RESERVED_NAMES`. */
  extraReservedNames: string[];
  limits: Limits;
  /** Port the HTTP server listens on inside its container. */
  port: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const MIN_UPLOAD_SECRET_BYTES = 32;
export const PLACEHOLDER_PASSWORD = "change-me";

/** Limit settings that operators can change, by environment variable. */
const LIMIT_SETTINGS: ReadonlyArray<[string, keyof Limits]> = [
  ["DROPSITE_MAX_SITES_PER_USER", "maxSitesPerUser"],
  ["DROPSITE_MAX_FILES_PER_DEPLOY", "maxFilesPerDeploy"],
  ["DROPSITE_MAX_FILE_BYTES", "maxFileBytes"],
  ["DROPSITE_MAX_DEPLOY_BYTES", "maxDeployBytes"],
  ["DROPSITE_DEPLOY_TTL_SECONDS", "deployTtlSeconds"],
  ["DROPSITE_NAME_COOLDOWN_DAYS", "nameCooldownDays"],
  ["DROPSITE_RATE_CLAIMS_PER_HOUR", "claimsPerHour"],
  ["DROPSITE_RATE_DEPLOYS_PER_HOUR", "deploysPerHour"],
  ["DROPSITE_RATE_REQUESTS_PER_MINUTE", "requestsPerMinute"],
];

/** Settings that may be 0 (for example a cooldown of 0 days in tests). */
const ZERO_ALLOWED = new Set<keyof Limits>(["nameCooldownDays"]);

type Env = Record<string, string | undefined>;

function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "::1"
  );
}

function readInteger(
  env: Env,
  name: string,
  fallback: number,
  allowZero: boolean,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new ConfigError(`${name} must be a whole number, got "${raw}".`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || (!allowZero && parsed === 0)) {
    throw new ConfigError(
      `${name} must be ${allowZero ? "0 or more" : "at least 1"}, got "${raw}".`,
    );
  }
  return parsed;
}

function readOrigin(env: Env): string {
  const raw = env.DROPSITE_API_ORIGIN?.trim() || "http://api.localhost:8080";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`DROPSITE_API_ORIGIN must be a URL, got "${raw}".`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(
      `DROPSITE_API_ORIGIN must use http or https, got "${raw}".`,
    );
  }
  if (
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new ConfigError(
      `DROPSITE_API_ORIGIN must be an origin like https://api.example.com, got "${raw}".`,
    );
  }
  return url.origin;
}

function readAppsDomain(env: Env): string {
  const raw = (
    env.DROPSITE_APPS_DOMAIN?.trim() || "apps.localhost"
  ).toLowerCase();
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (raw.length > 253 || !raw.split(".").every((part) => label.test(part))) {
    throw new ConfigError(
      `DROPSITE_APPS_DOMAIN must be a domain name, got "${raw}".`,
    );
  }
  return raw;
}

/**
 * Reads and validates the settings. Throws ConfigError, whose message names
 * the offending setting, when the server must not start.
 */
export function loadConfig(env: Env = process.env): Config {
  const uploadSecret = env.DROPSITE_UPLOAD_SECRET ?? "";
  if (uploadSecret === "") {
    throw new ConfigError(
      `DROPSITE_UPLOAD_SECRET is not set. Set it to a random value of at least ${MIN_UPLOAD_SECRET_BYTES} bytes, for example with: openssl rand -base64 48`,
    );
  }
  if (Buffer.byteLength(uploadSecret, "utf8") < MIN_UPLOAD_SECRET_BYTES) {
    throw new ConfigError(
      `DROPSITE_UPLOAD_SECRET is too short. It must be at least ${MIN_UPLOAD_SECRET_BYTES} bytes, for example from: openssl rand -base64 48`,
    );
  }

  const apiOrigin = readOrigin(env);
  const appsDomain = readAppsDomain(env);
  const databaseUrl = env.DATABASE_URL?.trim() || undefined;

  if (!isLocalHost(new URL(apiOrigin).hostname)) {
    const passwords = [env.POSTGRES_PASSWORD];
    if (databaseUrl) {
      try {
        passwords.push(decodeURIComponent(new URL(databaseUrl).password));
      } catch {
        // An unparsable DATABASE_URL is reported by the database adapter.
      }
    }
    if (passwords.includes(PLACEHOLDER_PASSWORD)) {
      throw new ConfigError(
        `The Postgres password is still the placeholder "${PLACEHOLDER_PASSWORD}" while DROPSITE_API_ORIGIN is not on localhost. Set POSTGRES_PASSWORD (and DATABASE_URL) to a real password.`,
      );
    }
  }

  const limits: Limits = { ...DEFAULT_LIMITS };
  for (const [name, key] of LIMIT_SETTINGS) {
    limits[key] = readInteger(
      env,
      name,
      DEFAULT_LIMITS[key],
      ZERO_ALLOWED.has(key),
    );
  }

  const extraReservedNames = (env.DROPSITE_RESERVED_NAMES ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");

  return {
    apiOrigin,
    apiBaseUrl: `${apiOrigin}/v1`,
    appsDomain,
    databaseUrl,
    uploadSecret,
    extraReservedNames,
    limits,
    port: readInteger(env, "PORT", 3000, false),
  };
}
