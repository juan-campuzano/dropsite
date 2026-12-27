import type { Context } from "hono";
import type { ApiApp, AppEnv } from "../app.js";
import { unauthenticated } from "../auth.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import {
  checkDocumentData,
  isJsonObject,
  isValidCollectionName,
} from "../documents.js";
import { ApiError } from "../errors.js";
import { isValidSiteName } from "../names.js";
import type {
  DataScope,
  Database,
  DocumentRecord,
  Registry,
  SiteRecord,
  User,
} from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import {
  collectionTopic,
  ownersTopic,
  userTopic,
  type Publisher,
} from "../realtime.js";
import { InvalidCursorError } from "../registry-errors.js";
import { newId } from "../tokens.js";
import { clientIp } from "./platform.js";
import { siteNotFound } from "./sites.js";

export interface DocumentDependencies {
  config: Config;
  registry: Registry;
  database: Database;
  clock: () => Date;
  rateLimits: RateLimiter;
  publisher: Publisher;
}

/** Who is calling a site's data operations, and as what. */
export interface SiteCaller {
  site: SiteRecord;
  /** Null for an anonymous read of a public site. */
  user: User | null;
  scope: DataScope;
}

export function documentJson(doc: DocumentRecord) {
  return {
    id: doc.id,
    collection: doc.collection,
    data: doc.data,
    visibility: doc.visibility,
    ownerId: doc.ownerId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function tokenNotAllowed(): ApiError {
  return new ApiError(
    "token_not_allowed",
    "Site data is reached through the site: use a site token, or the site owner's own account token.",
  );
}

/**
 * Resolves the caller of a data or files operation on the path's site
 * (spec/milestone-2/data.md#who-may-do-what):
 *
 * - a site token: already checked by `bearerAuth` (its site, incarnation and
 *   access);
 * - an account token: only the site's owner (`403 token_not_allowed`);
 * - no token: reads of a public site only (`401 unauthenticated`).
 */
export async function resolveSiteCaller(
  c: Context<AppEnv>,
  deps: Pick<DocumentDependencies, "registry" | "rateLimits">,
  opts: { write: boolean },
): Promise<SiteCaller> {
  const name = c.req.param("site") ?? "";
  const token = c.get("token") as AppEnv["Variables"]["token"] | undefined;
  const site = isValidSiteName(name) ? await deps.registry.getSite(name) : null;

  if (!token) {
    if (!site || site.visibility !== "public" || opts.write)
      throw unauthenticated();
    await deps.rateLimits.anonymousRead(clientIp(c));
    return {
      site,
      user: null,
      scope: { siteId: site.id, userId: null, isSiteOwner: false },
    };
  }

  if (!site) throw siteNotFound();
  const user = c.get("user");
  if (token.kind !== "site" && site.ownerId !== user.id)
    throw tokenNotAllowed();
  await deps.rateLimits.request(c);
  return {
    site,
    user,
    scope: {
      siteId: site.id,
      userId: user.id,
      isSiteOwner: site.ownerId === user.id,
    },
  };
}

function collectionOf(c: Context<AppEnv>): string {
  const name = c.req.param("collection") ?? "";
  if (!isValidCollectionName(name)) {
    throw new ApiError(
      "invalid_collection_name",
      "Collection names are 1 to 63 characters: lowercase letters, digits, _ and -, starting with a letter.",
      { details: { collection: name.slice(0, 100) } },
    );
  }
  return name;
}

function documentNotFound(): ApiError {
  return new ApiError("document_not_found", "No such document.");
}

function documentTooLarge(max: number, actual: number): ApiError {
  return new ApiError(
    "document_too_large",
    `The document is ${actual} bytes; the maximum is ${max}.`,
    { details: { max, actual } },
  );
}

function invalidDocument(reason: string): ApiError {
  return new ApiError("invalid_document", reason);
}

/** `/sites/{site}/collections` and its documents (spec/milestone-2/data.md). */
export function documentRoutes(api: ApiApp, deps: DocumentDependencies): void {
  const { config, database, clock, rateLimits, publisher } = deps;
  const { limits } = config;
  const dataLimits = {
    maxBytes: limits.maxDocumentBytes,
    maxDepth: limits.maxDocumentDepth,
  };

  const base = "/sites/:site/collections/:collection/documents";

  async function writer(
    c: Context<AppEnv>,
  ): Promise<SiteCaller & { user: User }> {
    const caller = await resolveSiteCaller(c, deps, { write: true });
    const user = caller.user!;
    await rateLimits.write(user.id, caller.site.id);
    return { ...caller, user };
  }

  /**
   * Tells subscribers that a document changed. The event holds its id only,
   * so who may read it is still decided by reading it. A failure is logged
   * and the write stands.
   */
  async function announce(
    type: "created" | "updated" | "deleted",
    site: SiteRecord,
    doc: DocumentRecord,
  ): Promise<void> {
    const topics =
      doc.visibility === "site"
        ? [collectionTopic(site, doc.collection)]
        : [
            userTopic(site, doc.collection, doc.ownerId),
            ownersTopic(site, doc.collection),
          ];
    await publisher.publish(topics, { type, id: doc.id });
  }

  /** The document, or 404; then 403 unless the caller may change it. */
  async function changeable(
    caller: SiteCaller & { user: User },
    collection: string,
    id: string,
  ): Promise<DocumentRecord> {
    const doc = await database.getDocument(caller.scope, collection, id);
    if (!doc) throw documentNotFound();
    if (doc.ownerId !== caller.user.id && !caller.scope.isSiteOwner) {
      throw new ApiError(
        "not_document_owner",
        "Only the document's owner and the site owner can change it.",
      );
    }
    return doc;
  }

  api.get("/sites/:site/collections", async (c) => {
    const caller = await resolveSiteCaller(c, deps, { write: false });
    if (!caller.scope.isSiteOwner) {
      throw new ApiError(
        "token_not_allowed",
        "Only the site owner can list the site's collections.",
      );
    }
    return c.json(
      { collections: await database.listCollections(caller.scope) },
      200,
    );
  });

  api.post(base, async (c) => {
    const caller = await writer(c);
    const collection = collectionOf(c);
    const body = await readJsonBody(c, limits.maxRequestBodyBytes);
    if (!isJsonObject(body)) {
      throw new ApiError(
        "invalid_request",
        "The request body must be a JSON object.",
      );
    }
    const visibility = body.visibility ?? "site";
    if (visibility !== "site" && visibility !== "owner") {
      throw new ApiError(
        "invalid_request",
        "visibility must be site or owner.",
        { details: { field: "visibility" } },
      );
    }
    const problem = checkDocumentData(body.data, dataLimits);
    if (problem?.kind === "too_large")
      throw documentTooLarge(dataLimits.maxBytes, problem.actual);
    if (problem) throw invalidDocument(problem.reason);
    const result = await database.createDocument(caller.scope, {
      collection,
      id: newId("doc", 16),
      data: body.data,
      visibility,
      now: clock(),
      maxDocuments: limits.maxDocumentsPerSite,
      maxCollections: limits.maxCollectionsPerSite,
    });
    switch (result.kind) {
      case "created":
        await announce("created", caller.site, result.document);
        return c.json(documentJson(result.document), 201);
      case "document_limit_reached":
        throw new ApiError(
          "document_limit_reached",
          `This site already holds ${limits.maxDocumentsPerSite} documents, the maximum.`,
          {
            details: {
              limit: "maxDocumentsPerSite",
              max: limits.maxDocumentsPerSite,
            },
          },
        );
      case "collection_limit_reached":
        throw new ApiError(
          "collection_limit_reached",
          `This site already has ${limits.maxCollectionsPerSite} collections, the maximum.`,
          {
            details: {
              limit: "maxCollectionsPerSite",
              max: limits.maxCollectionsPerSite,
            },
          },
        );
    }
  });

  api.get(base, async (c) => {
    const caller = await resolveSiteCaller(c, deps, { write: false });
    const collection = collectionOf(c);
    const query = c.req.query();
    const limitRaw = query.limit ?? "50";
    const limit = /^\d{1,3}$/.test(limitRaw) ? Number(limitRaw) : NaN;
    if (!(limit >= 1 && limit <= 100)) {
      throw new ApiError("invalid_request", "limit must be 1 to 100.", {
        details: { field: "limit" },
      });
    }
    const order = query.order ?? "desc";
    if (order !== "asc" && order !== "desc") {
      throw new ApiError("invalid_request", "order must be asc or desc.", {
        details: { field: "order" },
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
      const page = await database.listDocuments(caller.scope, collection, {
        limit,
        order,
        cursor: query.cursor,
        ownerId,
      });
      return c.json(
        {
          documents: page.items.map(documentJson),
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

  api.get(`${base}/:documentId`, async (c) => {
    const caller = await resolveSiteCaller(c, deps, { write: false });
    const collection = collectionOf(c);
    const doc = await database.getDocument(
      caller.scope,
      collection,
      c.req.param("documentId"),
    );
    if (!doc) throw documentNotFound();
    return c.json(documentJson(doc), 200);
  });

  api.patch(`${base}/:documentId`, async (c) => {
    const caller = await writer(c);
    const collection = collectionOf(c);
    const id = c.req.param("documentId");
    await changeable(caller, collection, id);
    const body = await readJsonBody(c, limits.maxRequestBodyBytes);
    if (!isJsonObject(body)) {
      throw new ApiError(
        "invalid_request",
        "The request body must be a JSON object.",
      );
    }
    if ("visibility" in body) {
      throw new ApiError("invalid_request", "visibility cannot be changed.", {
        details: { field: "visibility" },
      });
    }
    if (!isJsonObject(body.data))
      throw invalidDocument("data must be a JSON object (a merge patch).");
    const result = await database.patchDocument(
      caller.scope,
      collection,
      id,
      body.data,
      { now: clock(), ...dataLimits },
    );
    switch (result.kind) {
      case "updated":
        await announce("updated", caller.site, result.document);
        return c.json(documentJson(result.document), 200);
      case "not_found":
        throw documentNotFound();
      case "too_large":
        throw documentTooLarge(dataLimits.maxBytes, result.actual);
      case "invalid":
        throw invalidDocument(
          `The patched document must stay a JSON object nested at most ${dataLimits.maxDepth} levels deep, without the NUL character.`,
        );
    }
  });

  api.delete(`${base}/:documentId`, async (c) => {
    const caller = await writer(c);
    const collection = collectionOf(c);
    const id = c.req.param("documentId");
    const doc = await changeable(caller, collection, id);
    if (!(await database.deleteDocument(caller.scope, collection, id)))
      throw documentNotFound();
    await announce("deleted", caller.site, doc);
    return c.body(null, 204);
  });
}
