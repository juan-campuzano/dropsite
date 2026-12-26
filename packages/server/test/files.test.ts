import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import { expirePendingFiles } from "../src/routes/files.js";
import { createSiteAuth } from "../src/site-auth.js";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

const SITE = "http://my-site.apps.localhost:8080";
const sha = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

interface FileJson {
  id: string;
  name: string;
  size: number;
  contentType: string;
  sha256: string;
  ownerId: string;
  status: "pending" | "ready";
  createdAt: string;
  url?: string;
}
interface Created {
  file: FileJson;
  upload: {
    method: string;
    url: string;
    headers: Record<string, string>;
    expiresAt: string;
    hash: string;
    size: number;
  };
}

async function code(res: Response): Promise<string> {
  return ((await res.json()) as ErrorJson).error.code;
}

describe("user files (spec/milestone-2/files.md)", () => {
  let t: TestApi;
  let tokens: Record<"ana" | "ben" | "dee", string>;
  let siteId: string;
  const files = (site = "my-site") => `/v1/sites/${site}/files`;

  async function siteToken(userId: string, site = "my-site"): Promise<string> {
    const record = (await t.registry.getSite(site))!;
    if (record.ownerId !== userId)
      await t.registry.grantConsent(userId, record.id, { now: t.clock() });
    return createSiteAuth(t.config).signToken({
      site,
      sid: record.id,
      sub: userId,
      exp: Math.floor(t.clock().getTime() / 1000) + 900,
    });
  }

  function sessionCookie(userId: string, site = "my-site", sid = siteId) {
    return `ds_site=${createSiteAuth(t.config).signSession({
      site,
      sid,
      sub: userId,
      iat: Math.floor(t.clock().getTime() / 1000),
    })}`;
  }

  async function setup(env: Record<string, string> = {}) {
    t = await testApi({ env });
    await t.auth.createUser({
      id: "usr_dee",
      name: "Dee",
      email: "dee@example.com",
      password: "dee-password-123",
      emailVerified: true,
      canPublish: false,
      createdAt: t.clock().toISOString(),
    });
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    siteId = (await t.registry.getSite("my-site"))!.id;
    for (const email of ["ben@example.com", "dee@example.com"])
      await t.call("POST", "/v1/sites/my-site/invites", t.ana.token, {
        email,
      });
    tokens = {
      ana: await siteToken(t.ana.id),
      ben: await siteToken(t.ben.id),
      dee: await siteToken("usr_dee"),
    };
  }

  const createFile = (
    as: string,
    body: Record<string, unknown>,
    site = "my-site",
  ) => t.call("POST", files(site), as, body);

  async function newFile(
    as: string,
    content: string,
    meta: { name?: string; contentType?: string } = {},
  ): Promise<Created> {
    const res = await createFile(as, {
      name: meta.name ?? "cat.png",
      size: Buffer.byteLength(content),
      contentType: meta.contentType ?? "image/png",
      sha256: sha(content),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as Created;
  }

  const upload = (created: Created, content: string, origin?: string) =>
    t.app.request(new URL(created.upload.url).pathname, {
      method: created.upload.method,
      headers: {
        ...created.upload.headers,
        ...(origin ? { Origin: origin } : {}),
      },
      body: content,
    });

  const complete = (as: string, id: string) =>
    t.call("POST", `${files()}/${id}/complete`, as);

  async function readyFile(
    as: string,
    content: string,
    meta: { name?: string; contentType?: string } = {},
  ): Promise<FileJson> {
    const created = await newFile(as, content, meta);
    expect((await upload(created, content)).status).toBe(204);
    const res = await complete(as, created.file.id);
    expect(res.status).toBe(200);
    return (await res.json()) as FileJson;
  }

  const serve = (url: string, headers: Record<string, string> = {}) =>
    t.app.request(url, { headers });

  describe("with default limits", () => {
    beforeEach(async () => {
      await setup();
    });

    test("M2-FILES-001 create, upload and complete a file", async () => {
      const content = "\x89PNG fake cat";
      const res = await createFile(tokens.ben, {
        name: "cat.png",
        size: Buffer.byteLength(content),
        contentType: "image/png",
        sha256: sha(content),
      });
      expect(res.status).toBe(201);
      const created = (await res.json()) as Created;
      expect(created.file).toMatchObject({
        name: "cat.png",
        status: "pending",
        ownerId: t.ben.id,
        contentType: "image/png",
      });
      expect(created.file.id).toMatch(/^file_/);
      expect(created.file).not.toHaveProperty("url");
      expect(created.upload).toMatchObject({
        method: "PUT",
        headers: { "content-type": "image/png" },
        hash: sha(content),
        size: Buffer.byteLength(content),
      });
      expect((await upload(created, content)).status).toBe(204);
      const done = await complete(tokens.ben, created.file.id);
      expect(done.status).toBe(200);
      const ready = (await done.json()) as FileJson;
      expect(ready.status).toBe("ready");
      expect(ready.url).toBe(`${SITE}/_ds/files/${created.file.id}/cat.png`);
    });

    test("M2-FILES-002 completing before the upload answers 409; completing a ready file again answers 200", async () => {
      const created = await newFile(tokens.ben, "abc");
      const early = await complete(tokens.ben, created.file.id);
      expect(early.status).toBe(409);
      expect(await code(early)).toBe("file_incomplete");
      await upload(created, "abc");
      expect((await complete(tokens.ben, created.file.id)).status).toBe(200);
      const again = await complete(tokens.ben, created.file.id);
      expect(again.status).toBe(200);
      expect(((await again.json()) as FileJson).status).toBe("ready");
    });

    test("M2-FILES-003 wrong bytes answer 422 and the file stays incomplete", async () => {
      const created = await newFile(tokens.ben, "right!");
      const wrong = await upload(created, "wrong!");
      expect(wrong.status).toBe(422);
      expect(await code(wrong)).toBe("hash_mismatch");
      expect(await code(await complete(tokens.ben, created.file.id))).toBe(
        "file_incomplete",
      );
      const longer = await upload(created, "right!!");
      expect(longer.status).toBe(422);
      expect(await code(longer)).toBe("size_mismatch");
    });

    test("M2-FILES-004 a file over 10 MiB answers 413 file_too_large", async () => {
      const res = await createFile(tokens.ben, {
        name: "big.bin",
        size: 10_485_761,
        contentType: "application/octet-stream",
        sha256: "a".repeat(64),
      });
      expect(res.status).toBe(413);
      const body = (await res.json()) as ErrorJson;
      expect(body.error.code).toBe("file_too_large");
      expect(body.error.details?.limit).toBe("maxUploadBytes");
    });

    test("M2-FILES-006 bad names answer 400 invalid_file_name", async () => {
      for (const name of [
        "a/b.png",
        "..",
        "a\\b",
        "bad\u0007name",
        "x".repeat(256),
      ]) {
        const res = await createFile(tokens.ben, {
          name,
          size: 1,
          contentType: "text/plain",
          sha256: "a".repeat(64),
        });
        expect(res.status, JSON.stringify(name)).toBe(400);
        expect(await code(res)).toBe("invalid_file_name");
      }
      const bad = await createFile(tokens.ben, {
        name: "ok.txt",
        size: 1,
        contentType: "Text/Plain",
        sha256: "a".repeat(64),
      });
      expect(await code(bad)).toBe("invalid_request");
    });

    test("M2-FILES-007 inline types keep their type; others download as octet-stream; all are sandboxed", async () => {
      const cases: Array<[string, string, string, string]> = [
        ["a.png", "image/png", "image/png", "inline"],
        ["a.pdf", "application/pdf", "application/pdf", "inline"],
        ["a.txt", "text/plain", "text/plain; charset=utf-8", "inline"],
        [
          "a.html",
          "text/html",
          "application/octet-stream",
          "attachment; filename*=UTF-8''a.html",
        ],
        [
          "a.svg",
          "image/svg+xml",
          "application/octet-stream",
          "attachment; filename*=UTF-8''a.svg",
        ],
      ];
      const cookie = sessionCookie(t.ben.id);
      for (const [name, declared, servedType, disposition] of cases) {
        const file = await readyFile(tokens.ben, `content of ${name}`, {
          name,
          contentType: declared,
        });
        const res = await serve(file.url!, { Cookie: cookie });
        expect(res.status, name).toBe(200);
        expect(res.headers.get("content-type"), name).toBe(servedType);
        expect(res.headers.get("content-disposition"), name).toBe(disposition);
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("content-security-policy")).toBe(
          "default-src 'none'; sandbox",
        );
        expect(res.headers.get("cache-control")).toBe("private, max-age=300");
        expect(await res.text()).toBe(`content of ${name}`);
      }
    });

    test("M2-FILES-008 a private file needs a session; a public one is cached publicly", async () => {
      const file = await readyFile(tokens.ben, "pixels");
      const res = await serve(file.url!);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        `/_ds/login?return=${encodeURIComponent(new URL(file.url!).pathname)}`,
      );
      await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
        visibility: "public",
      });
      const open = await serve(file.url!);
      expect(open.status).toBe(200);
      expect(open.headers.get("cache-control")).toBe("public, max-age=300");
    });

    test("M2-FILES-009 a wrong name or a pending file is the platform 404", async () => {
      const cookie = sessionCookie(t.ben.id);
      const file = await readyFile(tokens.ben, "pixels");
      const wrong = await serve(`${SITE}/_ds/files/${file.id}/dog.png`, {
        Cookie: cookie,
      });
      expect(wrong.status).toBe(404);
      expect(wrong.headers.get("content-type")).toMatch(/text\/html/);
      const pending = await newFile(tokens.ben, "later");
      await upload(pending, "later");
      const res = await serve(`${SITE}/_ds/files/${pending.file.id}/cat.png`, {
        Cookie: cookie,
      });
      expect(res.status).toBe(404);
    });

    test("M2-FILES-010 only the uploader and the site owner delete a file", async () => {
      const file = await readyFile(tokens.ben, "pixels");
      const dee = await t.call("DELETE", `${files()}/${file.id}`, tokens.dee);
      expect(dee.status).toBe(403);
      expect(await code(dee)).toBe("not_file_owner");
      expect(
        (await t.call("DELETE", `${files()}/${file.id}`, tokens.ana)).status,
      ).toBe(204);
      const served = await serve(file.url!, {
        Cookie: sessionCookie(t.ben.id),
      });
      expect(served.status).toBe(404);
      const got = await t.call("GET", `${files()}/${file.id}`, tokens.ben);
      expect(got.status).toBe(404);
      expect(await code(got)).toBe("file_not_found");
    });

    test("M2-FILES-012 owner=me lists only the caller's ready files, newest first", async () => {
      await readyFile(tokens.ana, "ana's");
      t.clock.advance(1);
      const first = await readyFile(tokens.ben, "ben 1");
      t.clock.advance(1);
      const second = await readyFile(tokens.ben, "ben 2");
      await newFile(tokens.ben, "pending");
      const res = await t.call("GET", `${files()}?owner=me`, tokens.ben);
      const body = (await res.json()) as { files: FileJson[] };
      expect(body.files.map((f) => f.id)).toEqual([second.id, first.id]);
      expect(body.files.every((f) => f.url)).toBe(true);
      const all = (await (await t.call("GET", files(), tokens.dee)).json()) as {
        files: FileJson[];
      };
      expect(all.files).toHaveLength(3);
    });

    test("M2-FILES-013 deploying a new version keeps every file; deleting the site removes them", async () => {
      const file = await readyFile(tokens.ben, "survivor");
      const deploy = await t.call(
        "POST",
        "/v1/sites/my-site/deploys",
        t.ana.token,
        {
          files: [{ path: "index.html", hash: sha("hi"), size: 2 }],
        },
      );
      const created = (await deploy.json()) as {
        id: string;
        uploads: Array<{ url: string; headers: Record<string, string> }>;
      };
      for (const u of created.uploads)
        await t.app.request(new URL(u.url).pathname, {
          method: "PUT",
          headers: u.headers,
          body: "hi",
        });
      expect(
        (
          await t.call(
            "POST",
            `/v1/sites/my-site/deploys/${created.id}/finalize`,
            t.ana.token,
          )
        ).status,
      ).toBe(200);
      const served = await serve(file.url!, {
        Cookie: sessionCookie(t.ben.id),
      });
      expect(await served.text()).toBe("survivor");
      await t.call("DELETE", "/v1/sites/my-site", t.ana.token);
      expect(await t.storage.statFile("my-site", file.id)).toBeNull();
    });

    test("M2-FILES-014 a matching If-None-Match answers 304", async () => {
      const file = await readyFile(tokens.ben, "etag me");
      const cookie = sessionCookie(t.ben.id);
      const first = await serve(file.url!, { Cookie: cookie });
      const etag = first.headers.get("etag")!;
      expect(etag).toBe(`"${sha("etag me")}"`);
      const again = await serve(file.url!, {
        Cookie: cookie,
        "If-None-Match": etag,
      });
      expect(again.status).toBe(304);
    });

    test("a pending file is visible only to its uploader", async () => {
      const created = await newFile(tokens.ben, "secret");
      expect(
        (await t.call("GET", `${files()}/${created.file.id}`, tokens.ben))
          .status,
      ).toBe(200);
      expect(
        (await t.call("GET", `${files()}/${created.file.id}`, tokens.dee))
          .status,
      ).toBe(404);
      expect((await complete(tokens.dee, created.file.id)).status).toBe(404);
    });

    test("M2-ISO-007 a file of site B is not found on site A, in the API and at its URL", async () => {
      await t.call("POST", "/v1/sites", t.ben.token, { name: "bens-site" });
      const bensToken = await siteToken(t.ben.id, "bens-site");
      const content = "b's file";
      const res = await t.call("POST", files("bens-site"), bensToken, {
        name: "b.txt",
        size: Buffer.byteLength(content),
        contentType: "text/plain",
        sha256: sha(content),
      });
      const created = (await res.json()) as Created;
      await upload(created, content);
      await t.call(
        "POST",
        `${files("bens-site")}/${created.file.id}/complete`,
        bensToken,
      );
      const cross = await t.call(
        "GET",
        `${files()}/${created.file.id}`,
        tokens.ana,
      );
      expect(cross.status).toBe(404);
      expect(await code(cross)).toBe("file_not_found");
      const served = await serve(`${SITE}/_ds/files/${created.file.id}/b.txt`, {
        Cookie: sessionCookie(t.ana.id),
      });
      expect(served.status).toBe(404);
      expect(served.headers.get("content-type")).toMatch(/text\/html/);
    });

    test("M2-CORS-005 a file upload URL allows its site's origin; a deploy upload URL gets no CORS headers", async () => {
      const created = await newFile(tokens.ben, "cors");
      const path = new URL(created.upload.url).pathname;
      const preflight = await t.app.request(path, {
        method: "OPTIONS",
        headers: {
          Origin: SITE,
          "Access-Control-Request-Method": "PUT",
          "Access-Control-Request-Headers": "content-type",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(SITE);
      expect(preflight.headers.get("access-control-allow-methods")).toBe("PUT");
      expect(preflight.headers.get("access-control-allow-headers")).toBe(
        "Content-Type",
      );
      const put = await upload(created, "cors", SITE);
      expect(put.status).toBe(204);
      expect(put.headers.get("access-control-allow-origin")).toBe(SITE);

      const deploy = (await (
        await t.call("POST", "/v1/sites/my-site/deploys", t.ana.token, {
          files: [{ path: "a.txt", hash: sha("a"), size: 1 }],
        })
      ).json()) as { uploads: Array<{ url: string }> };
      const deployPreflight = await t.app.request(
        new URL(deploy.uploads[0]!.url).pathname,
        { method: "OPTIONS", headers: { Origin: SITE } },
      );
      expect(
        deployPreflight.headers.get("access-control-allow-origin"),
      ).toBeNull();
      const otherOrigin = await t.app.request(path, {
        method: "OPTIONS",
        headers: { Origin: "http://other.apps.localhost:8080" },
      });
      expect(otherOrigin.headers.get("access-control-allow-origin")).toBeNull();
    });

    test("anonymous visitors can list and read files of a public site only", async () => {
      await readyFile(tokens.ben, "public pixels");
      expect((await t.app.request(files())).status).toBe(401);
      await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
        visibility: "public",
      });
      const list = await t.app.request(files());
      expect(list.status).toBe(200);
      expect(((await list.json()) as { files: unknown[] }).files).toHaveLength(
        1,
      );
      const create = await t.app.request(files(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "x",
          size: 1,
          contentType: "text/plain",
          sha256: "a".repeat(64),
        }),
      });
      expect(create.status).toBe(401);
    });
  });

  test("M2-FILES-005 quotas count pending files, by bytes and by count", async () => {
    await setup({ DROPSITE_MAX_SITE_UPLOAD_BYTES: "1000" });
    await newFile(tokens.ben, "x".repeat(600));
    const res = await createFile(tokens.ben, {
      name: "two.bin",
      size: 600,
      contentType: "application/octet-stream",
      sha256: "a".repeat(64),
    });
    expect(res.status).toBe(403);
    expect(await code(res)).toBe("upload_quota_exceeded");

    await setup({ DROPSITE_MAX_FILES_PER_SITE: "1" });
    await newFile(tokens.ben, "one");
    const second = await createFile(tokens.ben, {
      name: "two.txt",
      size: 3,
      contentType: "text/plain",
      sha256: sha("two"),
    });
    expect(second.status).toBe(403);
    const body = (await second.json()) as ErrorJson;
    expect(body.error.code).toBe("upload_quota_exceeded");
    expect(body.error.details?.limit).toBe("maxFilesPerSite");
  });

  test("M2-FILES-011 a pending file older than an hour is removed with its bytes and frees the quota", async () => {
    await setup({ DROPSITE_MAX_FILES_PER_SITE: "1" });
    const created = await newFile(tokens.ben, "stale");
    await upload(created, "stale");
    expect(await t.storage.statFile("my-site", created.file.id)).not.toBeNull();
    t.clock.advance(3601);
    tokens.ben = await siteToken(t.ben.id);
    // Creating a file runs the same sweep that the server runs on a timer.
    const second = await newFile(tokens.ben, "fresh");
    expect(second.file.status).toBe("pending");
    expect(await t.storage.statFile("my-site", created.file.id)).toBeNull();
    expect(
      (await t.call("GET", `${files()}/${created.file.id}`, tokens.ben)).status,
    ).toBe(404);
  });

  test("expirePendingFiles reports what it removed", async () => {
    await setup();
    const created = await newFile(tokens.ben, "old");
    await upload(created, "old");
    t.clock.advance(3601);
    const removed = await expirePendingFiles({
      config: t.config,
      database: t.database,
      storage: t.storage,
      clock: t.clock,
    });
    expect(removed).toBe(1);
    expect(await t.storage.statFile("my-site", created.file.id)).toBeNull();
  });
});
