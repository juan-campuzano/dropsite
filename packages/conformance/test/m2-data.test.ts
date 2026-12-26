import { beforeAll, expect, test } from "vitest";
import { api } from "../src/api.js";
import { rawRequest } from "../src/browser.js";
import { createAndUpload, finalize, sha } from "../src/deploy.js";
import {
  cast,
  invite,
  liveSite,
  readyFile,
  signInToSite,
  siteOrigin,
  siteToken,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

const docs = (site: string, collection = "votes") =>
  `/sites/${site}/collections/${collection}/documents`;

describeProfile("default", "documents (M2-DB, M2-ISO)", () => {
  let ana: Person;
  let ben: Person;
  let cid: Person;
  let dee: Person;
  let site: string;
  let anaSite: string;
  let benSite: string;
  let deeSite: string;

  beforeAll(async () => {
    ({ ana, ben, cid, dee } = await cast());
    site = await liveSite(ana, "private");
    await invite(ana, site, ben.email);
    await invite(ana, site, dee.email);
    [anaSite, benSite, deeSite] = await Promise.all([
      siteToken(ana, site),
      siteToken(ben, site),
      siteToken(dee, site),
    ]);
  });

  const create = (token: string, data: unknown, extra: object = {}) =>
    api("POST", docs(site), { token, body: { data, ...extra } });

  test("M2-DB-001 a create answers the document with Ben as owner", async () => {
    const res = await create(benSite, { choice: "a" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      collection: "votes",
      data: { choice: "a" },
      visibility: "site",
      ownerId: ben.id,
    });
    expect(res.body.id).toBeTruthy();
    expect(res.body.createdAt).toBe(res.body.updatedAt);
  });

  test("M2-DB-002 the site owner reads and lists Ben's document", async () => {
    const doc = (await create(benSite, { choice: "b" })).body;
    expect(
      (await api("GET", `${docs(site)}/${doc.id}`, { token: anaSite })).body,
    ).toEqual(doc);
    const list = await api("GET", `${docs(site)}?limit=100`, {
      token: anaSite,
    });
    expect(list.body.documents.map((d: { id: string }) => d.id)).toContain(
      doc.id,
    );
  });

  test("M2-DB-003 an owner document is readable by its owner and the site owner only", async () => {
    const doc = (await create(benSite, { secret: 1 }, { visibility: "owner" }))
      .body;
    expect(
      (await api("GET", `${docs(site)}/${doc.id}`, { token: anaSite })).status,
    ).toBe(200);
    const hidden = await api("GET", `${docs(site)}/${doc.id}`, {
      token: deeSite,
    });
    expect(hidden.status).toBe(404);
    expect(hidden.body.error.code).toBe("document_not_found");
    const list = await api("GET", `${docs(site)}?limit=100`, {
      token: deeSite,
    });
    expect(list.body.documents.map((d: { id: string }) => d.id)).not.toContain(
      doc.id,
    );
  });

  test("M2-DB-004 another member cannot change Ben's document", async () => {
    const doc = (await create(benSite, { v: 1 })).body;
    const path = `${docs(site)}/${doc.id}`;
    for (const res of [
      await api("PATCH", path, { token: deeSite, body: { data: { v: 2 } } }),
      await api("DELETE", path, { token: deeSite }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("not_document_owner");
    }
    expect((await api("GET", path, { token: benSite })).body.data).toEqual({
      v: 1,
    });
  });

  test("M2-DB-005 the site owner deletes Ben's document", async () => {
    const doc = (await create(benSite, { v: 1 })).body;
    const path = `${docs(site)}/${doc.id}`;
    expect((await api("DELETE", path, { token: anaSite })).status).toBe(204);
    const res = await api("GET", path, { token: benSite });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("document_not_found");
  });

  test("M2-DB-006 PATCH is a JSON merge patch and moves updatedAt", async () => {
    const doc = (await create(benSite, { a: 1, b: { c: 2, d: 3 } })).body;
    await new Promise((r) => setTimeout(r, 10));
    const res = await api("PATCH", `${docs(site)}/${doc.id}`, {
      token: benSite,
      body: { data: { a: null, b: { c: 5 }, e: [1] } },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ b: { c: 5, d: 3 }, e: [1] });
    expect(Date.parse(res.body.updatedAt)).toBeGreaterThan(
      Date.parse(res.body.createdAt),
    );
  });

  test("M2-DB-007 20 concurrent patches of different keys all survive", async () => {
    const doc = (await create(benSite, {})).body;
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        api("PATCH", `${docs(site)}/${doc.id}`, {
          token: benSite,
          body: { data: { [`k${i}`]: i } },
        }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const final = await api("GET", `${docs(site)}/${doc.id}`, {
      token: benSite,
    });
    expect(Object.keys(final.body.data)).toHaveLength(20);
  });

  test("M2-DB-008 data that is not an object, or too deep, is invalid_document", async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 33; i++) deep = { d: deep };
    for (const data of [[], "x", 1, null, deep]) {
      const res = await create(benSite, data);
      expect(res.status, JSON.stringify(data).slice(0, 40)).toBe(400);
      expect(res.body.error.code).toBe("invalid_document");
    }
    const doc = (await create(benSite, { v: 1 })).body;
    const notObject = await api("PATCH", `${docs(site)}/${doc.id}`, {
      token: benSite,
      body: { data: [1] },
    });
    expect(notObject.body.error.code).toBe("invalid_document");
    const withVisibility = await api("PATCH", `${docs(site)}/${doc.id}`, {
      token: benSite,
      body: { data: {}, visibility: "owner" },
    });
    expect(withVisibility.status).toBe(400);
    expect(withVisibility.body.error.code).toBe("invalid_request");
  });

  test("M2-DB-009 262,145 bytes is too large; 262,144 is accepted", async () => {
    // {"s":"..."} is 8 bytes plus the string.
    const over = await create(benSite, { s: "x".repeat(262_145 - 8) });
    expect(over.status).toBe(413);
    expect(over.body.error.code).toBe("document_too_large");
    expect(over.body.error.details.max).toBe(262144);
    const exact = await create(benSite, { s: "x".repeat(262_144 - 8) });
    expect(exact.status).toBe(201);
  });

  test("M2-DB-010 collection names follow the rules", async () => {
    for (const name of ["Votes", "1st", "_x", "a.b", `a${"b".repeat(63)}`]) {
      const res = await api("POST", docs(site, name), {
        token: benSite,
        body: { data: {} },
      });
      expect(res.status, name).toBe(400);
      expect(res.body.error.code).toBe("invalid_collection_name");
    }
    for (const name of ["a", "my_votes-2", `a${"b".repeat(62)}`]) {
      const res = await api("POST", docs(site, name), {
        token: benSite,
        body: { data: {} },
      });
      expect(res.status, name).toBe(201);
    }
  });

  test("M2-DB-014 120 documents page newest first, then oldest first with order=asc", async () => {
    const own = await liveSite(ana, "private");
    await invite(ana, own, ben.email);
    const token = await siteToken(ana, own);
    const benToken = await siteToken(ben, own);
    // 60 writes each: the write limit is 60 per minute per user and site.
    const ids: string[] = [];
    for (const writer of [ana.token, benToken])
      for (let i = 0; i < 60; i++) {
        const res = await api("POST", docs(own, "many"), {
          token: writer,
          body: { data: { i } },
        });
        expect(res.status).toBe(201);
        ids.push(res.body.id);
      }
    const read = async (order: string) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await api(
          "GET",
          `${docs(own, "many")}?limit=50&order=${order}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          { token },
        );
        pages++;
        seen.push(...res.body.documents.map((d: { id: string }) => d.id));
        cursor = res.body.nextCursor;
      } while (cursor);
      return { seen, pages };
    };
    const desc = await read("desc");
    expect(desc.pages).toBe(3);
    expect(desc.seen).toEqual([...ids].reverse());
    const asc = await read("asc");
    expect(asc.seen).toEqual(ids);
  });

  test("M2-DB-015 owner=me lists only the caller's documents; anonymously it is 401", async () => {
    const own = await liveSite(ana, "public");
    const benToken = await siteToken(ben, own);
    await api("POST", docs(own), {
      token: ana.token,
      body: { data: { a: 1 } },
    });
    const mine = (
      await api("POST", docs(own), {
        token: benToken,
        body: { data: { b: 1 } },
      })
    ).body;
    const list = await api("GET", `${docs(own)}?owner=me`, { token: benToken });
    expect(list.body.documents.map((d: { id: string }) => d.id)).toEqual([
      mine.id,
    ]);
    const anonymous = await api("GET", `${docs(own)}?owner=me`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe("unauthenticated");
  });

  test("M2-DB-016 a public site's site documents are readable without a token, never writable", async () => {
    const own = await liveSite(ana, "public");
    const open = (
      await api("POST", docs(own), {
        token: ana.token,
        body: { data: { x: 1 } },
      })
    ).body;
    const hidden = (
      await api("POST", docs(own), {
        token: ana.token,
        body: { data: { y: 1 }, visibility: "owner" },
      })
    ).body;
    const list = await api("GET", docs(own));
    expect(list.status).toBe(200);
    const ids = list.body.documents.map((d: { id: string }) => d.id);
    expect(ids).toContain(open.id);
    expect(ids).not.toContain(hidden.id);
    expect((await api("GET", `${docs(own)}/${open.id}`)).status).toBe(200);
    for (const res of [
      await api("POST", docs(own), { body: { data: {} } }),
      await api("PATCH", `${docs(own)}/${open.id}`, { body: { data: {} } }),
      await api("DELETE", `${docs(own)}/${open.id}`),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("unauthenticated");
    }
  });

  test("M2-DB-017 a private site's documents need a token", async () => {
    const res = await api("GET", docs(site));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("unauthenticated");
  });

  test("M2-DB-018 any signed-in user writes on a signed-in site", async () => {
    const open = await liveSite(ana, "signed-in");
    const token = await siteToken(cid, open);
    const res = await api("POST", docs(open), {
      token,
      body: { data: { hi: true } },
    });
    expect(res.status).toBe(201);
  });

  test("M2-DB-019 the owner's account token works on her site; another account token does not", async () => {
    const created = await api("POST", docs(site, "acct"), {
      token: ana.token,
      body: { data: { by: "ana" } },
    });
    expect(created.status).toBe(201);
    expect(created.body.ownerId).toBe(ana.id);
    expect(
      (await api("GET", docs(site, "acct"), { token: ana.token })).status,
    ).toBe(200);
    const refused = await api("GET", docs(site, "acct"), { token: ben.token });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("token_not_allowed");
  });

  test("M2-DB-020 deleting a site deletes its documents", async () => {
    const own = await liveSite(ana, "private");
    await api("POST", docs(own), {
      token: ana.token,
      body: { data: { a: 1 } },
    });
    await api("DELETE", `/sites/${own}`, { token: ana.token });
    const gone = await api("GET", docs(own), { token: ana.token });
    expect(gone.status).toBe(404);
    expect(gone.body.error.code).toBe("site_not_found");
    await api("POST", "/sites", { token: ana.token, body: { name: own } });
    const empty = await api("GET", docs(own), { token: ana.token });
    expect(empty.body.documents).toEqual([]);
    const collections = await api("GET", `/sites/${own}/collections`, {
      token: ana.token,
    });
    expect(collections.body.collections).toEqual([]);
  });

  test("M2-DB-021 the owner lists collections with counts; a site token may not", async () => {
    const own = await liveSite(ana, "private");
    await invite(ana, own, ben.email);
    for (const [collection, n] of [
      ["one", 1],
      ["two", 2],
    ] as const)
      for (let i = 0; i < n; i++)
        await api("POST", docs(own, collection), {
          token: ana.token,
          body: { data: { i } },
        });
    const res = await api("GET", `/sites/${own}/collections`, {
      token: ana.token,
    });
    expect(res.status).toBe(200);
    expect(res.body.collections).toEqual(
      expect.arrayContaining([
        { name: "one", documentCount: 1 },
        { name: "two", documentCount: 2 },
      ]),
    );
    const token = await siteToken(ben, own);
    const refused = await api("GET", `/sites/${own}/collections`, { token });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("token_not_allowed");
  });

  test("M2-DB-022 an unknown id and a malformed cursor", async () => {
    const missing = await api("GET", `${docs(site)}/doc_doesnotexist`, {
      token: benSite,
    });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("document_not_found");
    const cursor = await api("GET", `${docs(site)}?cursor=%%%bad`, {
      token: benSite,
    });
    expect(cursor.status).toBe(400);
    expect(cursor.body.error.code).toBe("invalid_request");
  });

  test("M2-ISO-001 a site token sees only its site's documents", async () => {
    const a = await liveSite(ana, "private");
    const b = await liveSite(ben, "private");
    const onA = (
      await api("POST", docs(a, "notes"), {
        token: ana.token,
        body: { data: { site: "a" } },
      })
    ).body;
    const onB = (
      await api("POST", docs(b, "notes"), {
        token: ben.token,
        body: { data: { site: "b" } },
      })
    ).body;
    const token = await siteToken(ana, a);
    const list = await api("GET", docs(a, "notes"), { token });
    expect(list.body.documents.map((d: { id: string }) => d.id)).toEqual([
      onA.id,
    ]);
    const crossed = await api("GET", `${docs(a, "notes")}/${onB.id}`, {
      token,
    });
    expect(crossed.status).toBe(404);
    expect(crossed.body.error.code).toBe("document_not_found");
  });

  test("M2-ISO-006 site and owner fields in a body are ignored", async () => {
    const res = await api("POST", docs(site), {
      token: benSite,
      body: {
        data: { v: 1 },
        siteId: "site_other",
        site_id: "site_other",
        ownerId: ana.id,
        owner_id: ana.id,
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.ownerId).toBe(ben.id);
    expect(
      (await api("GET", `${docs(site)}/${res.body.id}`, { token: benSite }))
        .status,
    ).toBe(200);
  });
});

describeProfile("default", "files (M2-FILES, M2-ISO-007)", () => {
  let ana: Person;
  let ben: Person;
  let dee: Person;
  let site: string;
  let benSite: string;
  let deeSite: string;

  beforeAll(async () => {
    ({ ana, ben, dee } = await cast());
    site = await liveSite(ana, "private");
    await invite(ana, site, ben.email);
    await invite(ana, site, dee.email);
    benSite = await siteToken(ben, site);
    deeSite = await siteToken(dee, site);
  });

  const createFile = (
    token: string,
    body: { name: string; size: number; contentType: string; sha256: string },
    name = site,
  ) => api("POST", `/sites/${name}/files`, { token, body });

  test("M2-FILES-001 create, upload and complete make a ready file on the site's origin", async () => {
    const bytes = Buffer.from("png bytes");
    const created = await createFile(benSite, {
      name: "cat.png",
      size: bytes.length,
      contentType: "image/png",
      sha256: sha(bytes),
    });
    expect(created.status).toBe(201);
    const put = await fetch(created.body.upload.url, {
      method: created.body.upload.method,
      headers: created.body.upload.headers,
      body: new Uint8Array(bytes),
    });
    expect(put.status).toBe(204);
    const done = await api(
      "POST",
      `/sites/${site}/files/${created.body.file.id}/complete`,
      { token: benSite },
    );
    expect(done.status).toBe(200);
    expect(done.body.status).toBe("ready");
    expect(done.body.url).toBe(
      `${siteOrigin(site)}/_ds/files/${created.body.file.id}/cat.png`,
    );
  });

  test("M2-FILES-002 completing before the upload is file_incomplete; completing twice is 200", async () => {
    const bytes = Buffer.from("x");
    const created = await createFile(benSite, {
      name: "a.txt",
      size: 1,
      contentType: "text/plain",
      sha256: sha(bytes),
    });
    const complete = () =>
      api("POST", `/sites/${site}/files/${created.body.file.id}/complete`, {
        token: benSite,
      });
    const early = await complete();
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe("file_incomplete");
    await fetch(created.body.upload.url, {
      method: "PUT",
      headers: created.body.upload.headers,
      body: new Uint8Array(bytes),
    });
    expect((await complete()).status).toBe(200);
    expect((await complete()).status).toBe(200);
  });

  test("M2-FILES-003 wrong bytes are hash_mismatch; an extra byte is size_mismatch", async () => {
    const bytes = Buffer.from("abc");
    const created = await createFile(benSite, {
      name: "b.txt",
      size: 3,
      contentType: "text/plain",
      sha256: sha(bytes),
    });
    const put = (body: string) =>
      fetch(created.body.upload.url, {
        method: "PUT",
        headers: created.body.upload.headers,
        body,
      });
    const wrong = await put("abd");
    expect(wrong.status).toBe(422);
    expect(((await wrong.json()) as any).error.code).toBe("hash_mismatch");
    const incomplete = await api(
      "POST",
      `/sites/${site}/files/${created.body.file.id}/complete`,
      { token: benSite },
    );
    expect(incomplete.body.error.code).toBe("file_incomplete");
    const extra = await put("abcd");
    expect(extra.status).toBe(422);
    expect(((await extra.json()) as any).error.code).toBe("size_mismatch");
  });

  test("M2-FILES-004 a file over 10 MiB is refused at create", async () => {
    const res = await createFile(benSite, {
      name: "big.bin",
      size: 10_485_761,
      contentType: "application/octet-stream",
      sha256: "0".repeat(64),
    });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("file_too_large");
    expect(res.body.error.details.limit).toBe("maxUploadBytes");
  });

  test("M2-FILES-006 file names with separators, control characters or 256 bytes are invalid", async () => {
    for (const name of ["a/b.png", "..", "a\\b", "a\u0001b", "n".repeat(256)]) {
      const res = await createFile(benSite, {
        name,
        size: 1,
        contentType: "text/plain",
        sha256: "0".repeat(64),
      });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(res.body.error.code).toBe("invalid_file_name");
    }
  });

  test("M2-FILES-007 safe types display inline; everything else downloads", async () => {
    const cases = [
      ["a.png", "image/png", "image/png", "inline"],
      ["a.pdf", "application/pdf", "application/pdf", "inline"],
      ["a.txt", "text/plain", "text/plain; charset=utf-8", "inline"],
      ["a.html", "text/html", "application/octet-stream", "attachment"],
      ["a.svg", "image/svg+xml", "application/octet-stream", "attachment"],
    ] as const;
    for (const [name, type, served, disposition] of cases) {
      const file = await readyFile(
        benSite,
        site,
        name,
        `content of ${name}`,
        type,
      );
      const res = await ben.browser.request(file.url);
      expect(res.status, name).toBe(200);
      expect(res.header("content-type"), name).toBe(served);
      expect(res.header("content-disposition"), name).toMatch(
        new RegExp(`^${disposition}`),
      );
      expect(res.header("x-content-type-options")).toBe("nosniff");
      expect(res.header("content-security-policy")).toBe(
        "default-src 'none'; sandbox",
      );
    }
  });

  test("M2-FILES-008 a private site's file needs a session; a public site's is cached publicly", async () => {
    const file = await readyFile(
      benSite,
      site,
      "p.txt",
      "private",
      "text/plain",
    );
    const anonymous = await rawRequest(file.url);
    expect(anonymous.status).toBe(302);
    expect(anonymous.header("location")).toMatch(/^\/_ds\/login/);
    const open = await liveSite(ana, "public");
    const pub = await readyFile(
      ana.token,
      open,
      "p.txt",
      "public",
      "text/plain",
    );
    const res = await rawRequest(pub.url);
    expect(res.status).toBe(200);
    expect(res.header("cache-control")).toBe("public, max-age=300");
    expect(res.text).toBe("public");
  });

  test("M2-FILES-009 a wrong name and a pending file are the platform 404", async () => {
    const platform404 = await rawRequest(`${siteOrigin(`${site}-none`)}/`);
    const file = await readyFile(benSite, site, "right.txt", "r", "text/plain");
    const wrong = await ben.browser.request(
      file.url.replace("right.txt", "wrong.txt"),
    );
    expect(wrong.status).toBe(404);
    expect(wrong.text).toBe(platform404.text);
    const pending = await createFile(benSite, {
      name: "pending.txt",
      size: 1,
      contentType: "text/plain",
      sha256: sha("p"),
    });
    const res = await ben.browser.request(
      `${siteOrigin(site)}/_ds/files/${pending.body.file.id}/pending.txt`,
    );
    expect(res.status).toBe(404);
    expect(res.text).toBe(platform404.text);
  });

  test("M2-FILES-010 another member cannot delete Ben's file; the site owner can", async () => {
    const file = await readyFile(benSite, site, "del.txt", "d", "text/plain");
    const path = `/sites/${site}/files/${file.id}`;
    const refused = await api("DELETE", path, { token: deeSite });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("not_file_owner");
    expect((await api("DELETE", path, { token: ana.token })).status).toBe(204);
    const get = await api("GET", path, { token: benSite });
    expect(get.status).toBe(404);
    expect(get.body.error.code).toBe("file_not_found");
    // The serving cache window is 5 minutes, so check the platform 404 with
    // a fresh session request (no cache in between here).
    const served = await ben.browser.request(file.url);
    expect(served.status).toBe(404);
  });

  test("M2-FILES-012 owner=me lists the caller's ready files, newest first", async () => {
    const own = await liveSite(ana, "private");
    await invite(ana, own, ben.email);
    const token = await siteToken(ben, own);
    await readyFile(ana.token, own, "ana.txt", "a", "text/plain");
    const first = await readyFile(token, own, "one.txt", "1", "text/plain");
    const second = await readyFile(token, own, "two.txt", "2", "text/plain");
    await createFile(
      token,
      {
        name: "pending.txt",
        size: 1,
        contentType: "text/plain",
        sha256: sha("p"),
      },
      own,
    );
    const list = await api("GET", `/sites/${own}/files?owner=me`, { token });
    expect(list.body.files.map((f: { id: string }) => f.id)).toEqual([
      second.id,
      first.id,
    ]);
  });

  test("M2-FILES-013 files survive a new deploy and go with the site", async () => {
    const own = await liveSite(ana, "public");
    const file = await readyFile(
      ana.token,
      own,
      "keep.txt",
      "kept",
      "text/plain",
    );
    const next = await createAndUpload(ana, own, { "index.html": "v2" });
    expect((await finalize(ana, own, next.id)).status).toBe(200);
    expect((await rawRequest(file.url)).text).toBe("kept");
    await api("DELETE", `/sites/${own}`, { token: ana.token });
    await api("POST", "/sites", {
      token: ana.token,
      body: { name: own, visibility: "public" },
    });
    expect((await rawRequest(file.url)).status).toBe(404);
  });

  test("M2-FILES-014 a matching If-None-Match answers 304", async () => {
    const file = await readyFile(benSite, site, "etag.txt", "e", "text/plain");
    const first = await ben.browser.request(file.url);
    const etag = first.header("etag")!;
    expect(etag).toBe(`"${file.sha256}"`);
    const again = await ben.browser.request(file.url, {
      headers: { "if-none-match": etag },
    });
    expect(again.status).toBe(304);
  });

  test("M2-ISO-007 a file of site B is not found through site A", async () => {
    const a = await liveSite(ana, "private");
    const b = await liveSite(ben, "private");
    const onB = await readyFile(ben.token, b, "b.txt", "b", "text/plain");
    const token = await siteToken(ana, a);
    const res = await api("GET", `/sites/${a}/files/${onB.id}`, { token });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("file_not_found");
    await signInToSite(ana, a);
    const served = await ana.browser.request(
      `${siteOrigin(a)}/_ds/files/${onB.id}/b.txt`,
    );
    expect(served.status).toBe(404);
    expect(served.header("content-type")).toMatch(/text\/html/);
  });
});
