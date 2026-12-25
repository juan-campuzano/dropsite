import { createHash, randomBytes } from "node:crypto";

/** `ds_pat_` followed by 43 base64url characters (32 random bytes). */
export const ACCESS_TOKEN_PATTERN = /^ds_pat_[A-Za-z0-9_-]{43}$/;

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
