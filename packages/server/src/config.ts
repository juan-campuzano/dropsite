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

  // Milestone 2 (spec/milestone-2/docker.md).
  /** Root secret for sessions, site sessions and site tokens. At least 32 bytes. */
  authSecret: string;
  /** Who can create an account. */
  signup: "open" | "closed";
  /** Who may claim sites. */
  publishers: "approved" | "all";
  /** OAuth providers the operator configured. */
  oauth: {
    github: OAuthClient | null;
    google: OAuthClient | null;
  };
  /** Email delivery, when configured. */
  mail: { smtpUrl: string; from: string } | null;
  /** Port of the edge-check endpoint, only on the internal network. */
  internalPort: number;

  // Milestone 4 (spec/milestone-4/deploy.md).
  /** The AI provider the operator configured, or null for no AI. */
  ai: AiConfig | null;
  /** Live updates (milestone 4). Off refuses tickets and publishing. */
  realtime: boolean;
}

export type AiConfig =
  | {
      provider: "openai-compatible";
      model: string;
      baseUrl: string;
      apiKey: string | undefined;
    }
  | { provider: "bedrock"; model: string };

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const MIN_UPLOAD_SECRET_BYTES = 32;
export const MIN_AUTH_SECRET_BYTES = 32;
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
  // Milestone 2 (spec/milestone-2/limits-and-errors.md).
  ["DROPSITE_MAX_DOCUMENTS_PER_SITE", "maxDocumentsPerSite"],
  ["DROPSITE_MAX_DOCUMENT_BYTES", "maxDocumentBytes"],
  ["DROPSITE_MAX_COLLECTIONS_PER_SITE", "maxCollectionsPerSite"],
  ["DROPSITE_MAX_UPLOAD_BYTES", "maxUploadBytes"],
  ["DROPSITE_MAX_SITE_UPLOAD_BYTES", "maxSiteUploadBytes"],
  ["DROPSITE_MAX_FILES_PER_SITE", "maxFilesPerSite"],
  ["DROPSITE_MAX_INVITES_PER_SITE", "maxInvitesPerSite"],
  ["DROPSITE_CLI_TOKEN_IDLE_DAYS", "cliTokenIdleDays"],
  ["DROPSITE_SITE_TOKEN_SECONDS", "siteTokenSeconds"],
  ["DROPSITE_SITE_SESSION_DAYS", "siteSessionDays"],
  ["DROPSITE_EDGE_SESSION_SECONDS", "edgeSessionSeconds"],
  ["DROPSITE_RATE_WRITES_PER_MINUTE", "writesPerMinute"],
  ["DROPSITE_RATE_ANONYMOUS_PER_MINUTE", "anonymousReadsPerMinute"],
  // Milestone 4 (spec/milestone-4/limits-and-errors.md).
  ["DROPSITE_AI_TOKENS_PER_USER_PER_DAY", "aiTokensPerUserPerDay"],
  ["DROPSITE_AI_TOKENS_PER_DAY", "aiTokensPerDay"],
  ["DROPSITE_RATE_AI_PER_MINUTE", "aiCallsPerMinute"],
  ["DROPSITE_RATE_PUBLISHES_PER_MINUTE", "publishesPerMinute"],
];

/** Settings that may be 0 (for example a cooldown of 0 days in tests). */
const ZERO_ALLOWED = new Set<keyof Limits>(["nameCooldownDays"]);

function readChoice<T extends string>(
  env: Env,
  name: string,
  choices: readonly T[],
  fallback: T,
): T {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!(choices as readonly string[]).includes(raw)) {
    throw new ConfigError(
      `${name} must be one of ${choices.join(", ")}, got "${raw}".`,
    );
  }
  return raw as T;
}

function readPair(
  env: Env,
  first: string,
  second: string,
): [string, string] | null {
  const a = env[first]?.trim() ?? "";
  const b = env[second]?.trim() ?? "";
  if (a === "" && b === "") return null;
  if (a === "")
    throw new ConfigError(
      `${first} is not set, but ${second} is. Set both or neither.`,
    );
  if (b === "")
    throw new ConfigError(
      `${second} is not set, but ${first} is. Set both or neither.`,
    );
  return [a, b];
}

function readAuthSecret(env: Env, uploadSecret: string): string {
  const authSecret = env.DROPSITE_AUTH_SECRET ?? "";
  if (authSecret === "") {
    throw new ConfigError(
      `DROPSITE_AUTH_SECRET is not set. Set it to a random value of at least ${MIN_AUTH_SECRET_BYTES} bytes, different from DROPSITE_UPLOAD_SECRET, for example with: openssl rand -base64 48`,
    );
  }
  if (Buffer.byteLength(authSecret, "utf8") < MIN_AUTH_SECRET_BYTES) {
    throw new ConfigError(
      `DROPSITE_AUTH_SECRET is too short. It must be at least ${MIN_AUTH_SECRET_BYTES} bytes, for example from: openssl rand -base64 48`,
    );
  }
  if (authSecret === uploadSecret) {
    throw new ConfigError(
      "DROPSITE_AUTH_SECRET must differ from DROPSITE_UPLOAD_SECRET. Generate a separate random value for it.",
    );
  }
  return authSecret;
}

type Env = Record<string, string | undefined>;

function readAi(env: Env): AiConfig | null {
  const provider = readChoice(
    env,
    "DROPSITE_AI_PROVIDER",
    ["none", "openai-compatible", "bedrock"] as const,
    "none",
  );
  if (provider === "none") return null;
  const model = env.DROPSITE_AI_MODEL?.trim();
  if (!model)
    throw new ConfigError(
      `DROPSITE_AI_MODEL is not set, but DROPSITE_AI_PROVIDER is ${provider}.`,
    );
  if (provider === "bedrock") return { provider, model };
  const baseUrl = env.DROPSITE_AI_BASE_URL?.trim().replace(/\/+$/, "");
  if (!baseUrl || !/^https?:\/\/[^/]/.test(baseUrl) || !URL.canParse(baseUrl))
    throw new ConfigError(
      "DROPSITE_AI_BASE_URL must be the provider's http:// or https:// base URL, for example http://ollama:11434/v1.",
    );
  const apiKey = env.DROPSITE_AI_API_KEY?.trim() || undefined;
  return { provider, model, baseUrl, apiKey };
}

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

  const authSecret = readAuthSecret(env, uploadSecret);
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

  const github = readPair(
    env,
    "DROPSITE_GITHUB_CLIENT_ID",
    "DROPSITE_GITHUB_CLIENT_SECRET",
  );
  const google = readPair(
    env,
    "DROPSITE_GOOGLE_CLIENT_ID",
    "DROPSITE_GOOGLE_CLIENT_SECRET",
  );
  const smtp = readPair(env, "DROPSITE_SMTP_URL", "DROPSITE_MAIL_FROM");
  if (smtp) {
    try {
      const url = new URL(smtp[0]);
      if (url.protocol !== "smtp:" && url.protocol !== "smtps:")
        throw new Error();
    } catch {
      throw new ConfigError(
        `DROPSITE_SMTP_URL must be an smtp:// or smtps:// URL.`,
      );
    }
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
    authSecret,
    signup: readChoice(
      env,
      "DROPSITE_SIGNUP",
      ["open", "closed"] as const,
      "open",
    ),
    publishers: readChoice(
      env,
      "DROPSITE_PUBLISHERS",
      ["approved", "all"] as const,
      "approved",
    ),
    oauth: { github: oauthClient(github), google: oauthClient(google) },
    mail: smtp ? { smtpUrl: smtp[0], from: smtp[1] } : null,
    internalPort: readInteger(env, "DROPSITE_INTERNAL_PORT", 3001, false),
    ai: readAi(env),
    realtime:
      readChoice(env, "DROPSITE_REALTIME", ["on", "off"] as const, "on") ===
      "on",
  };
}

function oauthClient(pair: [string, string] | null): OAuthClient | null {
  return pair ? { clientId: pair[0], clientSecret: pair[1] } : null;
}
