import {
  applyMergePatch,
  checkDocumentData,
  decodeCursor,
  encodeCursor,
} from "../documents.js";
import type {
  CreateDocumentResult,
  DataScope,
  Database,
  DocumentRecord,
  FileRecord,
  Page,
  UpdateDocumentResult,
} from "../ports.js";

const clone = <T>(value: T): T => structuredClone(value);

function readable(doc: DocumentRecord, scope: DataScope): boolean {
  return (
    doc.visibility === "site" ||
    scope.isSiteOwner ||
    (scope.userId !== null && doc.ownerId === scope.userId)
  );
}

function compare(a: DocumentRecord, b: DocumentRecord): number {
  return (
    a.createdAt.localeCompare(b.createdAt) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

interface StoredFileRecord extends FileRecord {
  site: string;
}

function compareFiles(a: FileRecord, b: FileRecord): number {
  return (
    a.createdAt.localeCompare(b.createdAt) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

const publicFile = (file: StoredFileRecord): FileRecord => {
  const { site: _site, ...rest } = file;
  return clone(rest);
};

/**
 * In-memory `Database` for tests: one map of documents per site incarnation,
 * with the same access rules as the Postgres policies.
 */
export function createMemoryDatabase(): Database {
  const sites = new Map<string, Map<string, DocumentRecord>>();
  const files = new Map<string, Map<string, StoredFileRecord>>();
  const filesOf = (siteId: string) => {
    let map = files.get(siteId);
    if (!map) files.set(siteId, (map = new Map()));
    return map;
  };
  const docsOf = (siteId: string) => {
    let docs = sites.get(siteId);
    if (!docs) sites.set(siteId, (docs = new Map()));
    return docs;
  };

  return {
    async ping() {},

    async createDocument<T>(
      scope: DataScope,
      input: {
        collection: string;
        id: string;
        data: T;
        visibility: "site" | "owner";
        now: Date;
        maxDocuments: number;
        maxCollections: number;
      },
    ): Promise<CreateDocumentResult<T>> {
      if (scope.userId === null)
        throw new Error("memory database: a document needs an owner");
      const docs = docsOf(scope.siteId);
      if (docs.size >= input.maxDocuments)
        return { kind: "document_limit_reached" };
      const collections = new Set([...docs.values()].map((d) => d.collection));
      if (
        !collections.has(input.collection) &&
        collections.size >= input.maxCollections
      )
        return { kind: "collection_limit_reached" };
      const now = input.now.toISOString();
      const document: DocumentRecord<T> = {
        id: input.id,
        collection: input.collection,
        data: clone(input.data),
        visibility: input.visibility,
        ownerId: scope.userId,
        createdAt: now,
        updatedAt: now,
      };
      docs.set(input.id, clone(document) as DocumentRecord);
      return { kind: "created", document };
    },

    async getDocument<T>(scope: DataScope, collection: string, id: string) {
      const doc = sites.get(scope.siteId)?.get(id);
      if (!doc || doc.collection !== collection || !readable(doc, scope))
        return null;
      return clone(doc) as DocumentRecord<T>;
    },

    async listDocuments<T>(
      scope: DataScope,
      collection: string,
      page: {
        limit: number;
        cursor?: string;
        order: "asc" | "desc";
        ownerId?: string;
      },
    ): Promise<Page<DocumentRecord<T>>> {
      const after = page.cursor ? decodeCursor(page.cursor) : null;
      let docs = [...(sites.get(scope.siteId)?.values() ?? [])].filter(
        (d) =>
          d.collection === collection &&
          readable(d, scope) &&
          (page.ownerId === undefined || d.ownerId === page.ownerId),
      );
      docs.sort(compare);
      if (page.order === "desc") docs.reverse();
      if (after) {
        const pivot = { createdAt: after.createdAt, id: after.id };
        docs = docs.filter((d) => {
          const c = compare(d, pivot as DocumentRecord);
          return page.order === "asc" ? c > 0 : c < 0;
        });
      }
      const items = docs.slice(0, page.limit).map(clone) as DocumentRecord<T>[];
      const last = items.at(-1);
      return docs.length > page.limit && last
        ? {
            items,
            nextCursor: encodeCursor({
              createdAt: last.createdAt,
              id: last.id,
            }),
          }
        : { items };
    },

    async patchDocument<T>(
      scope: DataScope,
      collection: string,
      id: string,
      patch: Record<string, unknown>,
      opts: { now: Date; maxBytes: number; maxDepth: number },
    ): Promise<UpdateDocumentResult<T>> {
      const doc = sites.get(scope.siteId)?.get(id);
      if (!doc || doc.collection !== collection || !readable(doc, scope))
        return { kind: "not_found" };
      const data = applyMergePatch(doc.data, patch);
      const problem = checkDocumentData(data, opts);
      if (problem?.kind === "too_large")
        return { kind: "too_large", actual: problem.actual };
      if (problem) return { kind: "invalid" };
      doc.data = data;
      doc.updatedAt = opts.now.toISOString();
      return { kind: "updated", document: clone(doc) as DocumentRecord<T> };
    },

    async deleteDocument(scope, collection, id) {
      const docs = sites.get(scope.siteId);
      const doc = docs?.get(id);
      if (!doc || doc.collection !== collection || !readable(doc, scope))
        return false;
      docs!.delete(id);
      return true;
    },

    async listCollections(scope) {
      const counts = new Map<string, number>();
      for (const doc of sites.get(scope.siteId)?.values() ?? [])
        counts.set(doc.collection, (counts.get(doc.collection) ?? 0) + 1);
      return [...counts]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, documentCount]) => ({ name, documentCount }));
    },

    async createFile(scope, file, { maxSiteBytes, maxFiles }) {
      const map = filesOf(scope.siteId);
      if (map.size >= maxFiles)
        return {
          kind: "quota_exceeded",
          limit: "maxFilesPerSite",
          max: maxFiles,
        };
      const used = [...map.values()].reduce((sum, f) => sum + f.size, 0);
      if (used + file.size > maxSiteBytes)
        return {
          kind: "quota_exceeded",
          limit: "maxSiteUploadBytes",
          max: maxSiteBytes,
        };
      const stored: StoredFileRecord = { ...clone(file), status: "pending" };
      map.set(file.id, stored);
      return { kind: "created", file: publicFile(stored) };
    },

    async getFile(scope, id) {
      const file = files.get(scope.siteId)?.get(id);
      return file ? publicFile(file) : null;
    },

    async listFiles(scope, page) {
      const after = page.cursor ? decodeCursor(page.cursor) : null;
      let list = [...(files.get(scope.siteId)?.values() ?? [])].filter(
        (f) =>
          f.status === "ready" &&
          (page.ownerId === undefined || f.ownerId === page.ownerId),
      );
      list.sort(compareFiles).reverse();
      if (after)
        list = list.filter(
          (f) => compareFiles(f, after as unknown as FileRecord) < 0,
        );
      const items = list.slice(0, page.limit).map(publicFile);
      const last = items.at(-1);
      return list.length > page.limit && last
        ? {
            items,
            nextCursor: encodeCursor({
              createdAt: last.createdAt,
              id: last.id,
            }),
          }
        : { items };
    },

    async markFileReady(scope, id) {
      const file = files.get(scope.siteId)?.get(id);
      if (!file) return null;
      file.status = "ready";
      return publicFile(file);
    },

    async deleteFileRecord(scope, id) {
      return files.get(scope.siteId)?.delete(id) ?? false;
    },

    async expirePendingFiles({ before }) {
      const expired: { siteId: string; site: string; id: string }[] = [];
      for (const [siteId, map] of files) {
        for (const file of [...map.values()]) {
          if (
            file.status === "pending" &&
            new Date(file.createdAt).getTime() < before.getTime()
          ) {
            map.delete(file.id);
            expired.push({ siteId, site: file.site, id: file.id });
          }
        }
      }
      return expired;
    },

    async deleteSiteData(siteId) {
      sites.delete(siteId);
      files.delete(siteId);
    },
  };
}
