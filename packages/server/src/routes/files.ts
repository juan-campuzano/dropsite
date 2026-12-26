import type { Context } from "hono";
import type { ApiApp, AppEnv } from "../app.js";
import { unauthenticated } from "../auth.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import { isJsonObject } from "../documents.js";
import { ApiError } from "../errors.js";
import { siteOrigin } from "../names.js";
import type {
  Database,
  FileRecord,
  Registry,
  SiteRecord,
  SiteStorage,
  User,
} from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import { InvalidCursorError } from "../registry-errors.js";
import { newId } from "../tokens.js";
import { resolveSiteCaller, type SiteCaller } from "./documents.js";

export interface FileDependencies {
  config: Config;
  registry: Registry;
  database: Database;
  storage: SiteStorage;
  clock: () => Date;
  rateLimits: RateLimiter;
}

const SHA256 = /^[0-9a-f]{64}$/;
/** `type/subtype` with optional parameters, lowercase (spec/milestone-2/files.md#names-and-types). */
const CONTENT_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:\s*;\s*[a-z0-9!#$&^_.+-]+=(?:[a-z0-9!#$&^_.+-]+|"[^"\\]*"))*$/;

/** Why a file name is refused, or null: 1 to 255 bytes, no slash, backslash, NUL or control character, not `.` or `..`. */
export function fileNameProblem(name: unknown): string | null {
  if (typeof name !== "string") return "name is required and must be a string.";
  const bytes = Buffer.byteLength(name, "utf8");
  if (bytes < 1 || bytes > 255) return "name must be 1 to 255 bytes.";
  if (name === "." || name === "..") return "name cannot be . or ..";
  // eslint-disable-next-line no-control-regex
  if (/[/\\\u0000-\u001f\u007f]/.test(name))
    return "name cannot contain a slash, a backslash or a control character.";
  return null;
}

export function fileUrl(
  site: string,
  file: FileRecord,
  config: Config,
): string {
  return `${siteOrigin(site, config.apiOrigin, config.appsDomain)}/_ds/files/${file.id}/${encodeURIComponent(file.name)}`;
}

export function fileJson(site: string, file: FileRecord, config: Config) {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    contentType: file.contentType,
    sha256: file.sha256,
    ownerId: file.ownerId,
    status: file.status,
    createdAt: file.createdAt,
    ...(file.status === "ready" ? { url: fileUrl(site, file, config) } : {}),
  };
}

/**
 * Deletes pending files older than the pending-file lifetime, records and
 * bytes (spec/milestone-2/files.md#upload-protocol).
 */
export async function expirePendingFiles(
  deps: Pick<FileDependencies, "config" | "database" | "storage" | "clock">,
): Promise<number> {
  const before = new Date(
    deps.clock().getTime() - deps.config.limits.pendingFileTtlSeconds * 1000,
  );
  const expired = await deps.database.expirePendingFiles({ before });
  for (const file of expired) await deps.storage.deleteFile(file.site, file.id);
  return expired.length;
}

function fileNotFound(): ApiError {
  return new ApiError("file_not_found", "No such file.");
}

/** `/sites/{site}/files` (spec/milestone-2/files.md). */
export function fileRoutes(api: ApiApp, deps: FileDependencies): void {
  const { config, database, storage, clock, rateLimits } = deps;
  const { limits } = config;

  /** A file the caller may see: ready, or pending and theirs (or the site owner's view). */
  async function visibleFile(
    caller: SiteCaller,
    id: string,
  ): Promise<FileRecord> {
    const file = await database.getFile(caller.scope, id);
    if (
      !file ||
      (file.status === "pending" &&
        (!caller.user || file.ownerId !== caller.user.id))
    )
      throw fileNotFound();
    return file;
  }

  async function signedIn(
    c: Context<AppEnv>,
  ): Promise<SiteCaller & { user: User; site: SiteRecord }> {
    const caller = await resolveSiteCaller(c, deps, { write: true });
    return { ...caller, user: caller.user! };
  }

  api.post("/sites/:site/files", async (c) => {
    const caller = await signedIn(c);
    await rateLimits.write(caller.user.id, caller.site.id);
    const body = await readJsonBody(c, limits.maxRequestBodyBytes);
    if (!isJsonObject(body)) {
      throw new ApiError(
        "invalid_request",
        "The request body must be a JSON object.",
      );
    }
    const nameProblem = fileNameProblem(body.name);
    if (nameProblem) {
      throw new ApiError("invalid_file_name", nameProblem, {
        details: { field: "name" },
      });
    }
    const { size, contentType, sha256 } = body;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new ApiError(
        "invalid_request",
        "size is required and must be a whole number of bytes.",
        { details: { field: "size" } },
      );
    }
    if (
      typeof contentType !== "string" ||
      contentType.length > 127 ||
      !CONTENT_TYPE.test(contentType)
    ) {
      throw new ApiError(
        "invalid_request",
        "contentType must be a lowercase type/subtype, at most 127 characters.",
        { details: { field: "contentType" } },
      );
    }
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
      throw new ApiError(
        "invalid_request",
        "sha256 must be 64 lowercase hex characters.",
        { details: { field: "sha256" } },
      );
    }
    if (size > limits.maxUploadBytes) {
      throw new ApiError(
        "file_too_large",
        `The file is ${size} bytes; the maximum is ${limits.maxUploadBytes}.`,
        {
          details: {
            limit: "maxUploadBytes",
            max: limits.maxUploadBytes,
            actual: size,
          },
        },
      );
    }
    // Expired pending files stop counting toward the quota.
    await expirePendingFiles(deps);
    const now = clock();
    const result = await database.createFile(
      caller.scope,
      {
        id: newId("file", 16),
        site: caller.site.name,
        name: body.name as string,
        size,
        contentType,
        sha256,
        ownerId: caller.user.id,
        createdAt: now.toISOString(),
      },
      {
        maxSiteBytes: limits.maxSiteUploadBytes,
        maxFiles: limits.maxFilesPerSite,
      },
    );
    if (result.kind === "quota_exceeded") {
      throw new ApiError(
        "upload_quota_exceeded",
        result.limit === "maxFilesPerSite"
          ? `This site already has ${result.max} files, the maximum.`
          : `This upload would take the site's files over ${result.max} bytes.`,
        { details: { limit: result.limit, max: result.max } },
      );
    }
    const upload = await storage.signFileUpload(
      caller.site.name,
      caller.site.id,
      result.file.id,
      { hash: sha256, size, contentType },
      {
        expiresAt: new Date(
          now.getTime() + limits.pendingFileTtlSeconds * 1000,
        ),
      },
    );
    return c.json(
      {
        file: fileJson(caller.site.name, result.file, config),
        upload: { ...upload, hash: sha256, size },
      },
      201,
    );
  });

  api.post("/sites/:site/files/:fileId/complete", async (c) => {
    const caller = await signedIn(c);
    const file = await visibleFile(caller, c.req.param("fileId"));
    if (file.status === "ready")
      return c.json(fileJson(caller.site.name, file, config), 200);
    const stored = await storage.statFile(caller.site.name, file.id);
    if (!stored || stored.size !== file.size || stored.hash !== file.sha256) {
      throw new ApiError(
        "file_incomplete",
        "The file's content has not been uploaded yet, or does not match its size and hash.",
      );
    }
    await storage.commitFile(caller.site.name, file.id);
    const ready = await database.markFileReady(caller.scope, file.id);
    if (!ready) throw fileNotFound();
    return c.json(fileJson(caller.site.name, ready, config), 200);
  });

  api.get("/sites/:site/files", async (c) => {
    const caller = await resolveSiteCaller(c, deps, { write: false });
    const query = c.req.query();
    const limitRaw = query.limit ?? "50";
    const limit = /^\d{1,3}$/.test(limitRaw) ? Number(limitRaw) : NaN;
    if (!(limit >= 1 && limit <= 100)) {
      throw new ApiError("invalid_request", "limit must be 1 to 100.", {
        details: { field: "limit" },
      });
    }
    let ownerId: string | undefined;
    if (query.owner !== undefined) {
      if (query.owner !== "me") {
        throw new ApiError("invalid_request", "owner can only be me.", {
          details: { field: "owner" },
        });
      }
      if (!caller.user) throw unauthenticated();
      ownerId = caller.user.id;
    }
    try {
      const page = await database.listFiles(caller.scope, {
        limit,
        cursor: query.cursor,
        ownerId,
      });
      return c.json(
        {
          files: page.items.map((f) => fileJson(caller.site.name, f, config)),
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        },
        200,
      );
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        throw new ApiError("invalid_request", "The cursor is not valid.", {
          details: { field: "cursor" },
        });
      }
      throw error;
    }
  });

  api.get("/sites/:site/files/:fileId", async (c) => {
    const caller = await resolveSiteCaller(c, deps, { write: false });
    const file = await visibleFile(caller, c.req.param("fileId"));
    return c.json(fileJson(caller.site.name, file, config), 200);
  });

  api.delete("/sites/:site/files/:fileId", async (c) => {
    const caller = await signedIn(c);
    const file = await visibleFile(caller, c.req.param("fileId"));
    if (file.ownerId !== caller.user.id && !caller.scope.isSiteOwner) {
      throw new ApiError(
        "not_file_owner",
        "Only the file's uploader and the site owner can delete it.",
      );
    }
    if (!(await database.deleteFileRecord(caller.scope, file.id)))
      throw fileNotFound();
    await storage.deleteFile(caller.site.name, file.id);
    return c.body(null, 204);
  });
}
