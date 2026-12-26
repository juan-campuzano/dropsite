import { beforeEach, describe, expect, test } from "vitest";
import type { DataScope, Database } from "../ports.js";
import { InvalidCursorError } from "../registry-errors.js";

/**
 * Behavior every `Database` implementation must have for documents and file records
 * (spec/milestone-2/data.md). Run it from an adapter's tests with a factory
 * that returns an empty database. Site ids are opaque strings here.
 */
export function describeDatabaseContract(
  name: string,
  makeDatabase: () => Promise<Database>,
): void {
  const T0 = new Date("2027-01-10T15:00:00.000Z");
  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const limits = { maxDocuments: 10_000, maxCollections: 100 };
  const patchOpts = (now = at(60)) => ({
    now,
    maxBytes: 262_144,
    maxDepth: 32,
  });

  const SITE_A = "site_aaaaaaaaaaaaaaaa";
  const SITE_B = "site_bbbbbbbbbbbbbbbb";
  const as = (
    userId: string | null,
    siteId = SITE_A,
    isSiteOwner = false,
  ): DataScope => ({ siteId, userId, isSiteOwner });
  const ana = as("usr_ana", SITE_A, true);
  const ben = as("usr_ben");
  const dee = as("usr_dee");
  const anonymous = as(null);

  let counter = 0;
  const newId = () => `doc_${String(++counter).padStart(8, "0")}`;

  describe(`${name}: Database contract`, () => {
    let db: Database;

    beforeEach(async () => {
      db = await makeDatabase();
    });

    async function create(
      scope: DataScope,
      data: Record<string, unknown> = { n: 1 },
      opts: {
        collection?: string;
        visibility?: "site" | "owner";
        now?: Date;
        id?: string;
        maxDocuments?: number;
        maxCollections?: number;
      } = {},
    ) {
      const result = await db.createDocument(scope, {
        collection: opts.collection ?? "notes",
        id: opts.id ?? newId(),
        data,
        visibility: opts.visibility ?? "site",
        now: opts.now ?? T0,
        maxDocuments: opts.maxDocuments ?? limits.maxDocuments,
        maxCollections: opts.maxCollections ?? limits.maxCollections,
      });
      if (result.kind !== "created") throw new Error(result.kind);
      return result.document;
    }

    test("creates a document and reads it back", async () => {
      const doc = await create(ben, { choice: "a", nested: { x: [1, 2] } });
      expect(doc).toMatchObject({
        collection: "notes",
        data: { choice: "a", nested: { x: [1, 2] } },
        visibility: "site",
        ownerId: "usr_ben",
        createdAt: T0.toISOString(),
        updatedAt: T0.toISOString(),
      });
      expect(await db.getDocument(ana, "notes", doc.id)).toEqual(doc);
      expect(await db.getDocument(anonymous, "notes", doc.id)).toEqual(doc);
      expect(await db.getDocument(ben, "other", doc.id)).toBeNull();
      expect(await db.getDocument(ben, "notes", "doc_missing")).toBeNull();
    });

    test("owner documents are read only by their owner and the site owner", async () => {
      const doc = await create(ben, { secret: 1 }, { visibility: "owner" });
      expect(await db.getDocument(ben, "notes", doc.id)).not.toBeNull();
      expect(await db.getDocument(ana, "notes", doc.id)).not.toBeNull();
      expect(await db.getDocument(dee, "notes", doc.id)).toBeNull();
      expect(await db.getDocument(anonymous, "notes", doc.id)).toBeNull();
      const list = await db.listDocuments(dee, "notes", {
        limit: 50,
        order: "desc",
      });
      expect(list.items).toEqual([]);
      expect(
        (await db.patchDocument(dee, "notes", doc.id, { a: 1 }, patchOpts()))
          .kind,
      ).toBe("not_found");
      expect(await db.deleteDocument(dee, "notes", doc.id)).toBe(false);
    });

    test("M2-ISO-001 sites never see each other's documents", async () => {
      const a = await create(ana, { site: "a" });
      const b = await create(as("usr_ben", SITE_B, true), { site: "b" });
      const listA = await db.listDocuments(ana, "notes", {
        limit: 50,
        order: "desc",
      });
      expect(listA.items.map((d) => d.id)).toEqual([a.id]);
      expect(await db.getDocument(ana, "notes", b.id)).toBeNull();
      expect(
        (await db.patchDocument(ana, "notes", b.id, { x: 1 }, patchOpts()))
          .kind,
      ).toBe("not_found");
      expect(await db.deleteDocument(ana, "notes", b.id)).toBe(false);
      expect(
        await db.getDocument(as("usr_ben", SITE_B, true), "notes", b.id),
      ).not.toBeNull();
    });

    test("lists newest first, pages with cursors and filters by owner", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) {
        const scope = i % 2 === 0 ? ben : dee;
        ids.push((await create(scope, { i }, { now: at(i) })).id);
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await db.listDocuments(ana, "notes", {
          limit: 3,
          cursor,
          order: "desc",
        });
        seen.push(...page.items.map((d) => d.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual([...ids].reverse());

      const asc = await db.listDocuments(ana, "notes", {
        limit: 100,
        order: "asc",
      });
      expect(asc.items.map((d) => d.id)).toEqual(ids);
      expect(asc.nextCursor).toBeUndefined();

      const mine = await db.listDocuments(ben, "notes", {
        limit: 100,
        order: "desc",
        ownerId: "usr_ben",
      });
      expect(mine.items.map((d) => d.id)).toEqual([
        ids[6],
        ids[4],
        ids[2],
        ids[0],
      ]);
    });

    test("documents created in the same millisecond page without repeats", async () => {
      const ids = new Set<string>();
      for (let i = 0; i < 5; i++) ids.add((await create(ben, { i })).id);
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await db.listDocuments(ben, "notes", {
          limit: 2,
          cursor,
          order: "asc",
        });
        seen.push(...page.items.map((d) => d.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen.length).toBe(5);
      expect(new Set(seen)).toEqual(ids);
    });

    test("a malformed cursor throws InvalidCursorError", async () => {
      await expect(
        db.listDocuments(ben, "notes", {
          limit: 10,
          cursor: "not a cursor",
          order: "desc",
        }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    });

    test("patches with RFC 7396 merge semantics and records updatedAt", async () => {
      const doc = await create(ben, { a: 1, b: { c: 2, d: 3 } });
      const result = await db.patchDocument(
        ben,
        "notes",
        doc.id,
        { a: null, b: { c: 5 }, e: [1] },
        patchOpts(at(5)),
      );
      expect(result.kind).toBe("updated");
      if (result.kind !== "updated") return;
      expect(result.document.data).toEqual({ b: { c: 5, d: 3 }, e: [1] });
      expect(result.document.updatedAt).toBe(at(5).toISOString());
      expect(result.document.createdAt).toBe(T0.toISOString());
      expect((await db.getDocument(ben, "notes", doc.id))!.data).toEqual({
        b: { c: 5, d: 3 },
        e: [1],
      });
    });

    test("a patch whose result is too large or too deep changes nothing", async () => {
      const doc = await create(ben, { a: 1 });
      const big = await db.patchDocument(
        ben,
        "notes",
        doc.id,
        { s: "x".repeat(300_000) },
        patchOpts(),
      );
      expect(big.kind).toBe("too_large");
      if (big.kind === "too_large") expect(big.actual).toBeGreaterThan(262_144);
      let deep: Record<string, unknown> = {};
      for (let i = 0; i < 40; i++) deep = { d: deep };
      expect(
        (await db.patchDocument(ben, "notes", doc.id, deep, patchOpts())).kind,
      ).toBe("invalid");
      expect((await db.getDocument(ben, "notes", doc.id))!.data).toEqual({
        a: 1,
      });
    });

    test("concurrent patches of different keys all survive", async () => {
      const doc = await create(ben, {});
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          db.patchDocument(ben, "notes", doc.id, { [`k${i}`]: i }, patchOpts()),
        ),
      );
      const data = (await db.getDocument(ben, "notes", doc.id))!.data as Record<
        string,
        number
      >;
      expect(Object.keys(data).sort()).toEqual(
        Array.from({ length: 20 }, (_, i) => `k${i}`).sort(),
      );
    });

    test("deletes a document once", async () => {
      const doc = await create(ben);
      expect(await db.deleteDocument(ben, "notes", doc.id)).toBe(true);
      expect(await db.deleteDocument(ben, "notes", doc.id)).toBe(false);
      expect(await db.getDocument(ben, "notes", doc.id)).toBeNull();
    });

    test("enforces the document and collection limits, counting every owner's documents", async () => {
      await create(ben, {}, { visibility: "owner" });
      await create(dee, {}, { collection: "votes" });
      const tooMany = await db.createDocument(ben, {
        collection: "notes",
        id: newId(),
        data: {},
        visibility: "site",
        now: T0,
        maxDocuments: 2,
        maxCollections: 100,
      });
      expect(tooMany.kind).toBe("document_limit_reached");
      const newCollection = await db.createDocument(dee, {
        collection: "third",
        id: newId(),
        data: {},
        visibility: "site",
        now: T0,
        maxDocuments: 100,
        maxCollections: 2,
      });
      expect(newCollection.kind).toBe("collection_limit_reached");
      await create(dee, {}, { collection: "votes", maxCollections: 2 });
    });

    test("lists collections with counts that include owner documents", async () => {
      await create(ben, {}, { collection: "votes" });
      await create(dee, {}, { collection: "votes", visibility: "owner" });
      const doc = await create(ben, {}, { collection: "alpha" });
      expect(await db.listCollections(ana)).toEqual([
        { name: "alpha", documentCount: 1 },
        { name: "votes", documentCount: 2 },
      ]);
      await db.deleteDocument(ben, "alpha", doc.id);
      expect(await db.listCollections(ana)).toEqual([
        { name: "votes", documentCount: 2 },
      ]);
    });

    test("deleteSiteData removes one site's documents only", async () => {
      await create(ana, { a: 1 });
      const b = await create(as("usr_ben", SITE_B, true), { b: 1 });
      await db.deleteSiteData(SITE_A);
      expect(
        (await db.listDocuments(ana, "notes", { limit: 10, order: "desc" }))
          .items,
      ).toEqual([]);
      expect(await db.listCollections(ana)).toEqual([]);
      expect(
        await db.getDocument(as("usr_ben", SITE_B, true), "notes", b.id),
      ).not.toBeNull();
    });

    // ---- Files (spec/milestone-2/files.md) ----

    const fileOpts = { maxSiteBytes: 1_000, maxFiles: 3 };
    let fileCounter = 0;
    const newFile = (
      ownerId: string,
      size = 100,
      createdAt = T0,
      site = "my-site",
    ) => ({
      id: `file_${String(++fileCounter).padStart(8, "0")}`,
      site,
      name: "cat.png",
      size,
      contentType: "image/png",
      sha256: "a".repeat(64),
      ownerId,
      createdAt: createdAt.toISOString(),
    });

    async function createFile(scope: DataScope, file = newFile("usr_ben")) {
      const result = await db.createFile(scope, file, fileOpts);
      if (result.kind !== "created") throw new Error(result.kind);
      return result.file;
    }

    test("records a pending file, marks it ready and deletes it", async () => {
      const file = await createFile(ben);
      expect(file).toMatchObject({
        name: "cat.png",
        size: 100,
        contentType: "image/png",
        ownerId: "usr_ben",
        status: "pending",
        createdAt: T0.toISOString(),
      });
      expect(file).not.toHaveProperty("site");
      expect((await db.getFile(dee, file.id))!.status).toBe("pending");
      expect((await db.markFileReady(ben, file.id))!.status).toBe("ready");
      expect((await db.getFile(anonymous, file.id))!.status).toBe("ready");
      expect(await db.deleteFileRecord(ana, file.id)).toBe(true);
      expect(await db.deleteFileRecord(ana, file.id)).toBe(false);
      expect(await db.getFile(ana, file.id)).toBeNull();
      expect(await db.markFileReady(ana, file.id)).toBeNull();
    });

    test("file quotas count pending files, by bytes and by count", async () => {
      await createFile(ben, newFile("usr_ben", 600));
      const bytes = await db.createFile(ben, newFile("usr_ben", 600), fileOpts);
      expect(bytes).toEqual({
        kind: "quota_exceeded",
        limit: "maxSiteUploadBytes",
        max: 1_000,
      });
      await createFile(ben, newFile("usr_ben", 100));
      await createFile(dee, newFile("usr_dee", 100));
      const count = await db.createFile(dee, newFile("usr_dee", 1), fileOpts);
      expect(count).toEqual({
        kind: "quota_exceeded",
        limit: "maxFilesPerSite",
        max: 3,
      });
      const other = await db.createFile(
        as("usr_ben", SITE_B, true),
        newFile("usr_ben", 600, T0, "other"),
        fileOpts,
      );
      expect(other.kind).toBe("created");
    });

    test("lists only ready files, newest first, with cursors and the owner filter", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const scope = i % 2 ? dee : ben;
        const result = await db.createFile(
          scope,
          newFile(scope.userId!, 1, at(i)),
          { maxSiteBytes: 1_000_000, maxFiles: 100 },
        );
        if (result.kind !== "created") throw new Error(result.kind);
        const file = result.file;
        if (i !== 4) await db.markFileReady(ana, file.id);
        ids.push(file.id);
      }
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await db.listFiles(anonymous, { limit: 2, cursor });
        seen.push(...page.items.map((f) => f.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual([ids[3], ids[2], ids[1], ids[0]]);
      const bens = await db.listFiles(ben, { limit: 10, ownerId: "usr_ben" });
      expect(bens.items.map((f) => f.id)).toEqual([ids[2], ids[0]]);
      await expect(
        db.listFiles(ben, { limit: 10, cursor: "nope!" }),
      ).rejects.toBeInstanceOf(InvalidCursorError);
    });

    test("sites never see each other's files", async () => {
      const a = await createFile(ana, newFile("usr_ana"));
      await db.markFileReady(ana, a.id);
      const bScope = as("usr_ben", SITE_B, true);
      expect(await db.getFile(bScope, a.id)).toBeNull();
      expect(await db.markFileReady(bScope, a.id)).toBeNull();
      expect(await db.deleteFileRecord(bScope, a.id)).toBe(false);
      expect((await db.listFiles(bScope, { limit: 10 })).items).toEqual([]);
    });

    test("expirePendingFiles removes old pending files of every site and keeps the rest", async () => {
      const old = await createFile(ben, newFile("usr_ben", 1, T0));
      const fresh = await createFile(ben, newFile("usr_ben", 1, at(3600)));
      const readyOld = await createFile(ben, newFile("usr_ben", 1, T0));
      await db.markFileReady(ben, readyOld.id);
      const otherSite = await createFile(
        as("usr_ben", SITE_B, true),
        newFile("usr_ben", 1, T0, "other"),
      );
      const expired = await db.expirePendingFiles({ before: at(1800) });
      expect(expired.map((e) => [e.siteId, e.site, e.id]).sort()).toEqual(
        [
          [SITE_A, "my-site", old.id],
          [SITE_B, "other", otherSite.id],
        ].sort(),
      );
      expect(await db.getFile(ana, old.id)).toBeNull();
      expect(await db.getFile(ana, fresh.id)).not.toBeNull();
      expect(await db.getFile(ana, readyOld.id)).not.toBeNull();
      // Expired files stop counting toward the quota.
      await createFile(ben, newFile("usr_ben", 990));
    });

    test("deleteSiteData removes the site's files too", async () => {
      const file = await createFile(ana, newFile("usr_ana"));
      await db.deleteSiteData(SITE_A);
      expect(await db.getFile(ana, file.id)).toBeNull();
    });
  });
}
