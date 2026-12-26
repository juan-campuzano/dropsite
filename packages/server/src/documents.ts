import { InvalidCursorError } from "./registry-errors.js";

/**
 * Rules for documents shared by the server and the `Database` adapters
 * (spec/milestone-2/data.md).
 */

/** 1 to 63 characters, lowercase letters, digits, `_` and `-`, starting with a letter. */
export const COLLECTION_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

export function isValidCollectionName(name: string): boolean {
  return COLLECTION_NAME_PATTERN.test(name);
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Nesting depth: 0 for a scalar, 1 for `{}` or `[]`, one more for each level. */
export function jsonDepth(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  let deepest = 0;
  for (const child of Object.values(value as object)) {
    const depth = jsonDepth(child);
    if (depth > deepest) deepest = depth;
  }
  return deepest + 1;
}

/** Bytes of the value as the server serializes it: UTF-8, no whitespace. */
export function documentSize(data: unknown): number {
  return Buffer.byteLength(JSON.stringify(data), "utf8");
}

/** Whether any string or key in the value holds U+0000, which Postgres JSON cannot store. */
export function hasNulCharacter(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000");
  if (typeof value !== "object" || value === null) return false;
  for (const [key, child] of Object.entries(value as object)) {
    if (key.includes("\u0000") || hasNulCharacter(child)) return true;
  }
  return false;
}

/**
 * Why `data` is not acceptable as document data, or null when it is:
 * `invalid` (not an object, too deep, or holds U+0000) or `too_large`.
 */
export function checkDocumentData(
  data: unknown,
  limits: { maxBytes: number; maxDepth: number },
):
  | null
  | { kind: "invalid"; reason: string }
  | { kind: "too_large"; actual: number } {
  if (!isJsonObject(data))
    return { kind: "invalid", reason: "data must be a JSON object." };
  if (jsonDepth(data) > limits.maxDepth)
    return {
      kind: "invalid",
      reason: `data is nested more than ${limits.maxDepth} levels deep.`,
    };
  if (hasNulCharacter(data))
    return {
      kind: "invalid",
      reason: "data cannot contain the NUL character (U+0000).",
    };
  const actual = documentSize(data);
  if (actual > limits.maxBytes) return { kind: "too_large", actual };
  return null;
}

/** RFC 7396 JSON Merge Patch. Returns a new value; neither argument is changed. */
export function applyMergePatch(target: unknown, patch: unknown): unknown {
  if (!isJsonObject(patch)) return structuredClone(patch);
  const result: Record<string, unknown> = isJsonObject(target)
    ? structuredClone(target)
    : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = applyMergePatch(result[key], value);
  }
  return result;
}

/** Position of a document in a listing: by `createdAt`, then `id`. */
export interface DocumentCursor {
  createdAt: string;
  id: string;
}

export function encodeCursor(cursor: DocumentCursor): string {
  return Buffer.from(
    JSON.stringify([cursor.createdAt, cursor.id]),
    "utf8",
  ).toString("base64url");
}

/** Throws InvalidCursorError for anything `encodeCursor` did not produce. */
export function decodeCursor(raw: string): DocumentCursor {
  if (raw.length > 512 || !/^[A-Za-z0-9_-]+$/.test(raw))
    throw new InvalidCursorError();
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string" &&
      !Number.isNaN(Date.parse(value[0]))
    )
      return { createdAt: new Date(value[0]).toISOString(), id: value[1] };
  } catch {
    // fall through
  }
  throw new InvalidCursorError();
}
