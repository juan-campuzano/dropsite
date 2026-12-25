import { ApiError } from "./errors.js";
import type { Limits } from "./limits.js";
import { checkPath, SHA256_PATTERN } from "./paths.js";
import type { SiteFile } from "./ports.js";

const KNOWN_ENTRY_KEYS = new Set(["path", "hash", "size"]);

function invalid(message: string, details?: Record<string, unknown>): ApiError {
  return new ApiError("invalid_request", message, details ? { details } : {});
}

/**
 * Validates a create-deploy body (spec/milestone-1/deploy-protocol.md) in the
 * documented order: schema, then paths and duplicates in manifest order, then
 * limits. Returns the manifest's files.
 */
export function parseManifest(body: unknown, limits: Limits): SiteFile[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalid("The request body must be a JSON object with a files array.");
  }
  const files = (body as Record<string, unknown>).files;
  if (!Array.isArray(files))
    throw invalid("files must be an array.", { field: "files" });
  if (files.length === 0)
    throw invalid("files must list at least one file.", { field: "files" });

  const entries: SiteFile[] = [];
  for (const [index, entry] of files.entries()) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw invalid(
        `files[${index}] must be an object with path, hash and size.`,
        { index },
      );
    }
    const e = entry as Record<string, unknown>;
    const unknown = Object.keys(e).find((key) => !KNOWN_ENTRY_KEYS.has(key));
    if (unknown !== undefined) {
      throw invalid(`files[${index}] has an unknown field "${unknown}".`, {
        index,
        field: unknown,
      });
    }
    if (typeof e.path !== "string" || e.path.length === 0) {
      throw invalid(`files[${index}].path must be a non-empty string.`, {
        index,
        field: "path",
      });
    }
    if (typeof e.hash !== "string" || !SHA256_PATTERN.test(e.hash)) {
      throw invalid(
        `files[${index}].hash must be a lowercase hex SHA-256 (64 characters).`,
        {
          index,
          field: "hash",
        },
      );
    }
    if (
      typeof e.size !== "number" ||
      !Number.isSafeInteger(e.size) ||
      e.size < 0
    ) {
      throw invalid(`files[${index}].size must be a whole number of bytes.`, {
        index,
        field: "size",
      });
    }
    entries.push({ path: e.path, hash: e.hash, size: e.size });
  }

  const seen = new Set<string>();
  for (const { path } of entries) {
    const reason = checkPath(path, limits);
    if (reason !== null) {
      throw new ApiError(
        "invalid_path",
        `The path ${JSON.stringify(path)} is not allowed (${reason}).`,
        {
          details: { path, reason },
        },
      );
    }
    if (seen.has(path)) {
      throw new ApiError(
        "duplicate_path",
        `The path ${JSON.stringify(path)} appears more than once.`,
        {
          details: { path },
        },
      );
    }
    seen.add(path);
  }

  const tooBig = entries.find((f) => f.size > limits.maxFileBytes);
  if (tooBig) {
    throw new ApiError(
      "file_too_large",
      `${tooBig.path} is ${tooBig.size} bytes; the limit is ${limits.maxFileBytes} bytes per file.`,
      {
        details: {
          limit: "maxFileBytes",
          max: limits.maxFileBytes,
          actual: tooBig.size,
          path: tooBig.path,
        },
      },
    );
  }
  if (entries.length > limits.maxFilesPerDeploy) {
    throw new ApiError(
      "too_many_files",
      `The manifest has ${entries.length} files; the limit is ${limits.maxFilesPerDeploy}.`,
      {
        details: {
          limit: "maxFilesPerDeploy",
          max: limits.maxFilesPerDeploy,
          actual: entries.length,
        },
      },
    );
  }
  const total = entries.reduce((sum, f) => sum + f.size, 0);
  if (total > limits.maxDeployBytes) {
    throw new ApiError(
      "site_too_large",
      `The files add up to ${total} bytes; the limit is ${limits.maxDeployBytes} bytes per deploy.`,
      {
        details: {
          limit: "maxDeployBytes",
          max: limits.maxDeployBytes,
          actual: total,
        },
      },
    );
  }
  return entries;
}
