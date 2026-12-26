import { beforeEach, describe, expect, test } from "vitest";
import { createSiteAuth } from "../src/site-auth.js";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

interface DocJson {
  id: string;
  collection: string;
  data: Record<string, unknown>;
  visibility: "site" | "owner";
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}

async function code(res: Response): Promise<string> {
  return ((await res.json()) as ErrorJson).error.code;
}

describe("documents (spec/milestone-2/data.md)", () => {
  let t: TestApi;
  let tokens: Record<"ana" | "ben" | "dee" | "cid", string>;
  const docs = (collection = "votes", site = "my-site") =>
    `/v1/sites/${site}/collections/${collection}/documents`;

  async function addUser(id: string, name: string): Promise<void> {
    await t.auth.createUser({
      id,
      name,
      email: `${name.toLowerCase()}@example.com`,
      password: `${name.toLowerCase()}-password-123`,
      emailVerified: true,
      canPublish: false,
      createdAt: t.clock().toISOString(),
    });
  }

  /** A site token, after consent (and invite for private sites). */
  async function siteToken(
    userId: string,
    site = "my-site",
    seconds = 900,
  ): Promise<string> {
    const record = (await t.registry.getSite(site))!;
    if (record.ownerId !== userId)
      await t.registry.grantConsent(userId, record.id, { now: t.clock() });
    return createSiteAuth(t.config).signToken({
      site,
      sid: record.id,
      sub: userId,
      exp: Math.floor(t.clock().getTime() / 1000) + seconds,
    });
  }

  async function setup(env: Record<string, string> = {}) {
    t = await testApi({ env });
    await addUser("usr_dee", "Dee");
    await addUser("usr_cid", "Cid");
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    for (const email of ["ben@example.com", "dee@example.com"])
      await t.call("POST", "/v1/sites/my-site/invites", t.ana.token, {
        email,
      });
    tokens = {
      ana: await siteToken(t.ana.id),
      ben: await siteToken(t.ben.id),
      dee: await siteToken("usr_dee"),
      cid: "",
    };
  }

  const create = async (
    as: string,
    data: unknown,
    extra: Record<string, unknown> = {},
    collection = "votes",
  ) => t.call("POST", docs(collection), as, { data, ...extra });

  const created = async (
    as: string,
    data: Record<string, unknown> = { choice: "a" },
    extra: Record<string, unknown> = {},
  ) => {
    const res = await create(as, data, extra);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as DocJson;
  };

  describe("with default limits", () => {
    beforeEach(async () => {
      await setup();
    });

    test("M2-DB-001 creating a document answers 201 with its fields", async () => {
      const res = await create(tokens.ben, { choice: "a" });
      expect(res.status).toBe(201);
      const doc = (await res.json()) as DocJson;
      expect(doc.id).toMatch(/^doc_[A-Za-z0-9_-]+$/);
      expect(doc).toMatchObject({
        collection: "votes",
        data: { choice: "a" },
        visibility: "site",
        ownerId: t.ben.id,
      });
      expect(doc.createdAt).toBe(doc.updatedAt);
    });

    test("M2-DB-002 the site owner reads and lists another user's document", async () => {
      const doc = await created(tokens.ben);
      const got = await t.call("GET", `${docs()}/${doc.id}`, tokens.ana);
      expect(got.status).toBe(200);
      expect(await got.json()).toEqual(doc);
      const list = await t.call("GET", docs(), tokens.ana);
      expect(
        ((await list.json()) as { documents: DocJson[] }).documents,
      ).toEqual([doc]);
    });

    test("M2-DB-003 an owner document is hidden from other members", async () => {
      const doc = await created(
        tokens.ben,
        { secret: 1 },
        { visibility: "owner" },
      );
      expect(doc.visibility).toBe("owner");
      expect(
        (await t.call("GET", `${docs()}/${doc.id}`, tokens.ana)).status,
      ).toBe(200);
      const dee = await t.call("GET", `${docs()}/${doc.id}`, tokens.dee);
      expect(dee.status).toBe(404);
      expect(await code(dee)).toBe("document_not_found");
      const list = (await (await t.call("GET", docs(), tokens.dee)).json()) as {
        documents: DocJson[];
      };
      expect(list.documents).toEqual([]);
    });

    test("M2-DB-004 another member cannot update or delete a document", async () => {
      const doc = await created(tokens.ben, { a: 1 });
      const patch = await t.call("PATCH", `${docs()}/${doc.id}`, tokens.dee, {
        data: { a: 2 },
      });
      expect(patch.status).toBe(403);
      expect(await code(patch)).toBe("not_document_owner");
      const del = await t.call("DELETE", `${docs()}/${doc.id}`, tokens.dee);
      expect(del.status).toBe(403);
      expect(await code(del)).toBe("not_document_owner");
      const got = (await (
        await t.call("GET", `${docs()}/${doc.id}`, tokens.ben)
      ).json()) as DocJson;
      expect(got.data).toEqual({ a: 1 });
    });

    test("M2-DB-005 the site owner deletes a member's document", async () => {
      const doc = await created(tokens.ben);
      expect(
        (await t.call("DELETE", `${docs()}/${doc.id}`, tokens.ana)).status,
      ).toBe(204);
      const got = await t.call("GET", `${docs()}/${doc.id}`, tokens.ben);
      expect(got.status).toBe(404);
      expect(await code(got)).toBe("document_not_found");
    });

    test("M2-DB-006 PATCH applies a JSON merge patch and moves updatedAt", async () => {
      const doc = await created(tokens.ben, { a: 1, b: { c: 2, d: 3 } });
      t.clock.advance(5);
      const res = await t.call("PATCH", `${docs()}/${doc.id}`, tokens.ben, {
        data: { a: null, b: { c: 5 }, e: [1] },
      });
      expect(res.status).toBe(200);
      const after = (await res.json()) as DocJson;
      expect(after.data).toEqual({ b: { c: 5, d: 3 }, e: [1] });
      expect(after.updatedAt > after.createdAt).toBe(true);
    });

    test("M2-DB-007 20 concurrent patches of different keys all survive", async () => {
      const doc = await created(tokens.ben, {});
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          t.call("PATCH", `${docs()}/${doc.id}`, tokens.ben, {
            data: { [`k${i}`]: i },
          }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual(Array(20).fill(200));
      const got = (await (
        await t.call("GET", `${docs()}/${doc.id}`, tokens.ben)
      ).json()) as DocJson;
      expect(Object.keys(got.data)).toHaveLength(20);
    });

    test("M2-DB-008 data must be a JSON object at most 32 levels deep", async () => {
      let deep: Record<string, unknown> = {};
      for (let i = 0; i < 32; i++) deep = { d: deep };
      for (const data of [[], "x", 1, null, deep]) {
        const res = await create(tokens.ben, data);
        expect(res.status, JSON.stringify(data).slice(0, 40)).toBe(400);
        expect(await code(res)).toBe("invalid_document");
      }
      let ok: Record<string, unknown> = {};
      for (let i = 0; i < 31; i++) ok = { d: ok };
      expect((await create(tokens.ben, ok)).status).toBe(201);
      const doc = await created(tokens.ben);
      const notObject = await t.call(
        "PATCH",
        `${docs()}/${doc.id}`,
        tokens.ben,
        {
          data: [1],
        },
      );
      expect(notObject.status).toBe(400);
      expect(await code(notObject)).toBe("invalid_document");
      const visibility = await t.call(
        "PATCH",
        `${docs()}/${doc.id}`,
        tokens.ben,
        { data: {}, visibility: "owner" },
      );
      expect(visibility.status).toBe(400);
      expect(await code(visibility)).toBe("invalid_request");
    });

    test("M2-DB-009 a document over 262,144 bytes answers 413 document_too_large", async () => {
      const overhead = Buffer.byteLength(JSON.stringify({ s: "" }));
      const exact = { s: "x".repeat(262_144 - overhead) };
      const over = { s: "x".repeat(262_145 - overhead) };
      const res = await create(tokens.ben, over);
      expect(res.status).toBe(413);
      const body = (await res.json()) as ErrorJson;
      expect(body.error.code).toBe("document_too_large");
      expect(body.error.details).toMatchObject({ max: 262144, actual: 262145 });
      expect((await create(tokens.ben, exact)).status).toBe(201);
    });

    test("M2-DB-010 collection names are checked", async () => {
      for (const name of ["Votes", "1st", "_x", "a.b", `a${"b".repeat(63)}`]) {
        const res = await create(tokens.ben, {}, {}, name);
        expect(res.status, name).toBe(400);
        expect(await code(res)).toBe("invalid_collection_name");
      }
      for (const name of ["a", "my_votes-2", `a${"b".repeat(62)}`]) {
        expect((await create(tokens.ben, {}, {}, name)).status, name).toBe(201);
      }
    });

    test("M2-DB-014 listing pages through 120 documents newest first", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 120; i++) {
        t.clock.advance(1);
        ids.push((await created(tokens.ben, { i })).id);
      }
      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const res = await t.call(
          "GET",
          `${docs()}?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          tokens.ben,
        );
        const body = (await res.json()) as {
          documents: DocJson[];
          nextCursor?: string;
        };
        pages.push(body.documents.map((d) => d.id));
        cursor = body.nextCursor;
      } while (cursor);
      expect(pages.map((p) => p.length)).toEqual([50, 50, 20]);
      expect(pages.flat()).toEqual([...ids].reverse());
      const asc = (await (
        await t.call("GET", `${docs()}?limit=100&order=asc`, tokens.ben)
      ).json()) as { documents: DocJson[]; nextCursor?: string };
      expect(asc.documents.map((d) => d.id)).toEqual(ids.slice(0, 100));
      expect(asc.nextCursor).toBeDefined();
    });

    test("M2-DB-015 owner=me lists only the caller's documents and needs a caller", async () => {
      await created(tokens.ana);
      const mine = await created(tokens.ben);
      const res = await t.call("GET", `${docs()}?owner=me`, tokens.ben);
      const body = (await res.json()) as { documents: DocJson[] };
      expect(body.documents.map((d) => d.id)).toEqual([mine.id]);
      await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
        visibility: "public",
      });
      const anonymous = await t.app.request(`${docs()}?owner=me`);
      expect(anonymous.status).toBe(401);
      expect(await code(anonymous)).toBe("unauthenticated");
    });

    test("M2-DB-016 a public site's site documents can be read without a token, not written", async () => {
      await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
        visibility: "public",
      });
      const open = await created(tokens.ben, { open: 1 });
      await created(tokens.ben, { hidden: 1 }, { visibility: "owner" });
      const list = await t.app.request(docs());
      expect(list.status).toBe(200);
      expect(
        ((await list.json()) as { documents: DocJson[] }).documents.map(
          (d) => d.id,
        ),
      ).toEqual([open.id]);
      expect((await t.app.request(`${docs()}/${open.id}`)).status).toBe(200);
      const writes = [
        await t.app.request(docs(), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data: {} }),
        }),
        await t.app.request(`${docs()}/${open.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data: {} }),
        }),
        await t.app.request(`${docs()}/${open.id}`, { method: "DELETE" }),
      ];
      for (const res of writes) {
        expect(res.status).toBe(401);
        expect(await code(res)).toBe("unauthenticated");
      }
    });

    test("M2-DB-017 a private site cannot be listed without a token", async () => {
      const res = await t.app.request(docs());
      expect(res.status).toBe(401);
      expect(await code(res)).toBe("unauthenticated");
    });

    test("M2-DB-018 any signed-in user writes to a signed-in site", async () => {
      await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
        visibility: "signed-in",
      });
      const cid = await siteToken("usr_cid");
      expect((await create(cid, { hi: 1 })).status).toBe(201);
    });

    test("M2-DB-019 the owner's account token works on the site; another user's does not", async () => {
      const res = await create(t.ana.token, { via: "pat" });
      expect(res.status).toBe(201);
      expect(((await res.json()) as DocJson).ownerId).toBe(t.ana.id);
      expect((await t.call("GET", docs(), t.ana.token)).status).toBe(200);
      const ben = await t.call("GET", docs(), t.ben.token);
      expect(ben.status).toBe(403);
      expect(await code(ben)).toBe("token_not_allowed");
    });

    test("M2-DB-020 deleting the site removes its documents; a new claim starts empty", async () => {
      await created(tokens.ben);
      expect(
        (await t.call("DELETE", "/v1/sites/my-site", t.ana.token)).status,
      ).toBe(204);
      const gone = await t.call("GET", docs(), t.ana.token);
      expect(gone.status).toBe(404);
      expect(await code(gone)).toBe("site_not_found");
      await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
      const list = (await (
        await t.call("GET", docs(), t.ana.token)
      ).json()) as {
        documents: unknown[];
      };
      expect(list.documents).toEqual([]);
      const collections = (await (
        await t.call("GET", "/v1/sites/my-site/collections", t.ana.token)
      ).json()) as { collections: unknown[] };
      expect(collections.collections).toEqual([]);
    });

    test("M2-DB-021 the owner lists collections with counts; members cannot", async () => {
      await created(tokens.ben);
      await created(tokens.dee, { x: 1 }, { visibility: "owner" });
      await create(tokens.ben, { n: 1 }, {}, "notes");
      const res = await t.call(
        "GET",
        "/v1/sites/my-site/collections",
        t.ana.token,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        collections: [
          { name: "notes", documentCount: 1 },
          { name: "votes", documentCount: 2 },
        ],
      });
      const viaSiteToken = await t.call(
        "GET",
        "/v1/sites/my-site/collections",
        tokens.ana,
      );
      expect(viaSiteToken.status).toBe(200);
      const ben = await t.call(
        "GET",
        "/v1/sites/my-site/collections",
        tokens.ben,
      );
      expect(ben.status).toBe(403);
      expect(await code(ben)).toBe("token_not_allowed");
    });

    test("M2-DB-022 a missing document answers 404; a malformed cursor answers 400", async () => {
      const missing = await t.call("GET", `${docs()}/doc_nope`, tokens.ben);
      expect(missing.status).toBe(404);
      expect(await code(missing)).toBe("document_not_found");
      const cursor = await t.call(
        "GET",
        `${docs()}?cursor=garbage!`,
        tokens.ben,
      );
      expect(cursor.status).toBe(400);
      expect(await code(cursor)).toBe("invalid_request");
      for (const query of [
        "limit=0",
        "limit=101",
        "limit=x",
        "order=up",
        "owner=you",
      ]) {
        const res = await t.call("GET", `${docs()}?${query}`, tokens.ben);
        expect(res.status, query).toBe(400);
      }
    });

    test("M2-ISO-001 a site token for site A sees only A's documents", async () => {
      await t.call("POST", "/v1/sites", t.ben.token, { name: "bens-site" });
      const bensOwn = await siteToken(t.ben.id, "bens-site");
      const b = (await (
        await t.call("POST", docs("notes", "bens-site"), bensOwn, {
          data: { b: 1 },
        })
      ).json()) as DocJson;
      const a = (await (
        await create(tokens.ana, { a: 1 }, {}, "notes")
      ).json()) as DocJson;
      const list = (await (
        await t.call("GET", docs("notes"), tokens.ana)
      ).json()) as { documents: DocJson[] };
      expect(list.documents.map((d) => d.id)).toEqual([a.id]);
      const cross = await t.call("GET", `${docs("notes")}/${b.id}`, tokens.ana);
      expect(cross.status).toBe(404);
      expect(await code(cross)).toBe("document_not_found");
    });

    test("M2-ISO-006 site and owner fields in the body are ignored", async () => {
      const doc = await created(
        tokens.ben,
        { x: 1 },
        {
          siteId: "site_other",
          site_id: "site_other",
          ownerId: "usr_ana",
          owner_id: "usr_ana",
        },
      );
      expect(doc.ownerId).toBe(t.ben.id);
      expect(doc.data).toEqual({ x: 1 });
      expect(
        (await t.call("GET", `${docs()}/${doc.id}`, tokens.ben)).status,
      ).toBe(200);
    });

    test("data with the NUL character is refused", async () => {
      const res = await create(tokens.ben, { s: "a\u0000b" });
      expect(res.status).toBe(400);
      expect(await code(res)).toBe("invalid_document");
    });
  });

  test("M2-DB-011 the document limit counts every document, and frees up on delete", async () => {
    await setup({ DROPSITE_MAX_DOCUMENTS_PER_SITE: "5" });
    const docsMade: DocJson[] = [];
    for (let i = 0; i < 5; i++) docsMade.push(await created(tokens.ben, { i }));
    const sixth = await create(tokens.ben, { i: 6 });
    expect(sixth.status).toBe(403);
    expect(await code(sixth)).toBe("document_limit_reached");
    await t.call("DELETE", `${docs()}/${docsMade[0]!.id}`, tokens.ben);
    expect((await create(tokens.ben, { i: 7 })).status).toBe(201);
  });

  test("M2-DB-012 the collection limit refuses a third collection", async () => {
    await setup({ DROPSITE_MAX_COLLECTIONS_PER_SITE: "2" });
    await create(tokens.ben, {}, {}, "one");
    await create(tokens.ben, {}, {}, "two");
    const third = await create(tokens.ben, {}, {}, "three");
    expect(third.status).toBe(403);
    expect(await code(third)).toBe("collection_limit_reached");
    expect((await create(tokens.ben, {}, {}, "two")).status).toBe(201);
  });

  test("M2-DB-013 writes are limited per user per site", async () => {
    await setup({ DROPSITE_RATE_WRITES_PER_MINUTE: "5" });
    for (let i = 0; i < 5; i++)
      expect((await create(tokens.ben, { i })).status).toBe(201);
    const sixth = await create(tokens.ben, { i: 6 });
    expect(sixth.status).toBe(429);
    expect(await code(sixth)).toBe("rate_limited");
    expect(sixth.headers.get("retry-after")).toMatch(/^\d+$/);
    expect((await create(tokens.ana, { owner: 1 })).status).toBe(201);
  });
});
