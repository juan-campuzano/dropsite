import { createHash, randomBytes } from "node:crypto";

/** `ds_pat_` followed by 43 base64url characters (32 random bytes). */
export const ACCESS_TOKEN_PATTERN = /^ds_pat_[A-Za-z0-9_-]{43}$/;

/** `ds_cli_` followed by 43 base64url characters (spec/milestone-2/tokens-and-cli-login.md). */
export const CLI_TOKEN_PATTERN = /^ds_cli_[A-Za-z0-9_-]{43}$/;

/** Any account token: personal (`ds_pat_`) or CLI (`ds_cli_`). */
export const ACCOUNT_TOKEN_PATTERN = /^ds_(?:pat|cli|app)_[A-Za-z0-9_-]{43}$/;

/** Creates a new token for a native app, issued after its sign-in. */
export function generateAppToken(): string {
  return `ds_app_${randomBytes(32).toString("base64url")}`;
}

/** Creates a new CLI token, issued at the end of the device flow. */
export function generateCliToken(): string {
  return `ds_cli_${randomBytes(32).toString("base64url")}`;
}

/** Creates a new personal access token (spec/milestone-1/authentication.md). */
export function generateAccessToken(): string {
  return `ds_pat_${randomBytes(32).toString("base64url")}`;
}

/** Lowercase hex SHA-256: the only form in which tokens are stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** A random, URL-safe id with a type prefix, for example `usr_3kTq...`. */
export function newId(prefix: string, bytes = 12): string {
  return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}
