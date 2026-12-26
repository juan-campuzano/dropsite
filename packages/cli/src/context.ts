import { ApiClient } from "./api.js";
import { readConfig, type StoredConfig } from "./config.js";
import { readStoredToken } from "./credentials.js";
import { CliError, EXIT, notLoggedIn } from "./errors.js";
import type { CliIo } from "./io.js";

export interface GlobalOptions {
  apiUrl?: string;
  json: boolean;
}

/** Checks and normalizes an API base URL (no trailing slash). */
export function normalizeApiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new CliError(
      "usage",
      `"${raw}" is not a URL. Pass the API base URL, for example http://api.localhost:8080/v1.`,
      EXIT.usage,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError(
      "usage",
      `The API URL must use http or https, got "${raw}".`,
      EXIT.usage,
    );
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

/** API URL and token by precedence: flag, then environment, then the stored configuration. */
export async function resolveCredentials(
  io: CliIo,
  global: GlobalOptions,
): Promise<{
  apiUrl: string | undefined;
  token: string | undefined;
  /** Whether the token came from DROPSITE_TOKEN. */
  fromEnv: boolean;
  stored: StoredConfig;
}> {
  const stored = await readConfig(io);
  const raw =
    global.apiUrl ?? (io.env.DROPSITE_API_URL || undefined) ?? stored.apiUrl;
  const apiUrl = raw ? normalizeApiUrl(raw) : undefined;
  const envToken = io.env.DROPSITE_TOKEN || undefined;
  const token = envToken ?? (await readStoredToken(io, apiUrl, stored));
  return { apiUrl, token, fromEnv: envToken !== undefined, stored };
}

/** A client for commands that need to be logged in. */
export async function authenticatedClient(
  io: CliIo,
  global: GlobalOptions,
): Promise<ApiClient> {
  const { apiUrl, token } = await resolveCredentials(io, global);
  if (!token || !apiUrl) throw notLoggedIn();
  return new ApiClient(io, apiUrl, token);
}
