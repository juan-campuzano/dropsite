import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

interface UploadJson {
  hash: string;
  size: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}
interface DeployJson {
  id: string;
  site: string;
  status: string;
  createdAt: string;
  createdBy: string;
  expiresAt?: string;
  finalizedAt?: string;
  fileCount: number;
  totalBytes: number;
  url?: string;
  uploads?: UploadJson[];
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const entry = (path: string, content: string) => ({
  path,
  hash: sha(content),
  size: Buffer.byteLength(content),
});
type Local = Record<string, string>;

describe("deploys API", () => {
  let t: TestApi;
  const decoder = new TextDecoder();

  beforeEach(async () => {
    t = await testApi();
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" }))
        .status,
    ).toBe(201);
  });

  const create = (files: unknown, site = "my-site", as = t.ana.token) =>
    t.call("POST", `/v1/sites/${site}/deploys`, as, { files });
  const finalize = (id: string, site = "my-site", as = t.ana.token) =>
    t.call("POST", `/v1/sites/${site}/deploys/${id}/finalize`, as);
  const getDeploy = async (id: string, site = "my-site") =>
    (await (
      await t.call("GET", `/v1/sites/${site}/deploys/${id}`, t.ana.token)
    ).json()) as DeployJson;
  const upload = (u: UploadJson, content: string) =>
    t.app.request(new URL(u.url).pathname, {
      method: u.method,
      headers: u.headers,
      body: content,
    });
  const code = async (res: Response) =>
    ((await res.json()) as ErrorJson).error.code;

  /** Creates a deploy of `local` (path → content) and uploads what the server asks for. */
  async function deploy(local: Local, site = "my-site") {
    const files = Object.entries(local).map(([p, c]) => entry(p, c));
    const res = await create(files, site);
    expect(res.status).toBe(201);
    const created = (await res.json()) as DeployJson;
    const byHash = new Map(Object.values(local).map((c) => [sha(c), c]));
    for (const u of created.uploads!)
      expect((await upload(u, byHash.get(u.hash)!)).status).toBe(204);
    return created;
  }
  async function deployAndFinalize(local: Local, site = "my-site") {
    const created = await deploy(local, site);
    const res = await finalize(created.id, site);
    expect(res.status).toBe(200);
    return { created, finalized: (await res.json()) as DeployJson };
  }
  const servedText = (path: string, site = "my-site") => {
    const bytes = t.storage.servedFile(site, path);
    return bytes === undefined ? undefined : decoder.decode(bytes);
  };

  test("M1-DEPLOY-001 create, upload and finalize make both files live with their exact bytes", async () => {
    const created = await deploy({
      "index.html": "<h1>hi</h1>",
      "app.js": "console.log(1)",
    });
    expect(created.status).toBe("pending");
    expect(created.fileCount).toBe(2);
    expect(created.totalBytes).toBe(11 + 14);
    expect(created.uploads).toHaveLength(2);
    expect(created.createdBy).toBe(t.ana.id);
    expect(
      new Date(created.expiresAt!).getTime() -
        new Date(created.createdAt).getTime(),
    ).toBe(3600_000);

    const res = await finalize(created.id);
    expect(res.status).toBe(200);
    const finalized = (await res.json()) as DeployJson;
    expect(finalized).toMatchObject({
      id: created.id,
      status: "finalized",
      url: "http://my-site.apps.localhost:8080/",
    });
    expect(finalized.finalizedAt).toBeDefined();
    expect(finalized.expiresAt).toBeUndefined();
    const site = await (
      await t.call("GET", "/v1/sites/my-site", t.ana.token)
    ).json();
    expect(site).toMatchObject({
      liveDeployId: created.id,
      lastDeployedAt: finalized.finalizedAt,
    });
    expect(servedText("index.html")).toBe("<h1>hi</h1>");
    expect(servedText("app.js")).toBe("console.log(1)");
  });

  test("M1-DEPLOY-002 two paths sharing a hash need one upload", async () => {
    const res = await create([
      entry("a.txt", "same"),
      entry("b/c.txt", "same"),
    ]);
    const created = (await res.json()) as DeployJson;
    expect(created.uploads!.map((u) => u.hash)).toEqual([sha("same")]);
  });

  test("M1-DEPLOY-003 deploying the live manifest again needs no uploads", async () => {
    const local = { "index.html": "v1", "app.js": "js" };
    await deployAndFinalize(local);
    const again = await deploy(local);
    expect(again.uploads).toEqual([]);
    expect((await finalize(again.id)).status).toBe(200);
  });

  test("M1-DEPLOY-004 and 005 only new hashes are uploaded, and the new set is served exactly", async () => {
    await deployAndFinalize({ "a.txt": "A", "b.txt": "B1", "c.txt": "C" });
    const files = [
      entry("a.txt", "A"),
      entry("b.txt", "B2"),
      entry("d.txt", "D"),
    ];
    const created = (await (await create(files)).json()) as DeployJson;
    expect(created.uploads!.map((u) => u.hash).sort()).toEqual(
      [sha("B2"), sha("D")].sort(),
    );
    for (const u of created.uploads!)
      await upload(u, u.hash === sha("D") ? "D" : "B2");
    expect((await finalize(created.id)).status).toBe(200);
    expect(servedText("a.txt")).toBe("A");
    expect(servedText("b.txt")).toBe("B2");
    expect(servedText("d.txt")).toBe("D");
    expect(servedText("c.txt")).toBeUndefined();
  });

  test("M1-DEPLOY-006 a rename needs no upload", async () => {
    await deployAndFinalize({ "a.txt": "content" });
    const created = (await (
      await create([entry("b.txt", "content")])
    ).json()) as DeployJson;
    expect(created.uploads).toEqual([]);
    expect((await finalize(created.id)).status).toBe(200);
    expect(servedText("b.txt")).toBe("content");
    expect(servedText("a.txt")).toBeUndefined();
  });

  test("M1-DEPLOY-007 and 008 a missing blob blocks finalize until it is uploaded", async () => {
    const { created: live } = await deployAndFinalize({ "index.html": "old" });
    const res = await create([entry("index.html", "new"), entry("x.js", "x")]);
    const created = (await res.json()) as DeployJson;
    const xUpload = created.uploads!.find((u) => u.hash === sha("x"))!;
    const htmlUpload = created.uploads!.find((u) => u.hash === sha("new"))!;
    await upload(htmlUpload, "new");

    const incomplete = await finalize(created.id);
    expect(incomplete.status).toBe(409);
    const body = (await incomplete.json()) as ErrorJson;
    expect(body.error.code).toBe("deploy_incomplete");
    expect(body.error.details!.missing).toEqual([sha("x")]);
    expect((await getDeploy(created.id)).status).toBe("pending");
    expect(t.storage.liveDeployId("my-site")).toBe(live.id);
    expect(servedText("index.html")).toBe("old");

    expect((await upload(xUpload, "x")).status).toBe(204);
    expect((await finalize(created.id)).status).toBe(200);
    expect(servedText("index.html")).toBe("new");
  });

  test("M1-DEPLOY-009 finalizing a finalized deploy answers 200 and changes nothing", async () => {
    const { created, finalized } = await deployAndFinalize({
      "index.html": "v1",
    });
    t.clock.advance(60);
    const again = await finalize(created.id);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(finalized);
  });

  test("M1-DEPLOY-010 a newer deploy supersedes the pending one", async () => {
    const p1 = (await (
      await create([entry("a.txt", "one")])
    ).json()) as DeployJson;
    const p2 = (await (
      await create([entry("a.txt", "two")])
    ).json()) as DeployJson;
    expect(p2.status).toBe("pending");
    expect((await getDeploy(p1.id)).status).toBe("superseded");
    const late = await upload(p1.uploads![0]!, "one");
    expect(late.status).toBe(410);
    expect(await code(late)).toBe("upload_expired");
    const res = await finalize(p1.id);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("deploy_not_pending");
  });

  test("M1-DEPLOY-011 an expired pending deploy cannot be finalized and reads as expired", async () => {
    t = await testApi({ env: { DROPSITE_DEPLOY_TTL_SECONDS: "5" } });
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    const created = await deploy({ "index.html": "hi" });
    t.clock.advance(5);
    expect((await getDeploy(created.id)).status).toBe("expired");
    const res = await finalize(created.id);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("deploy_not_pending");
    const after = await getDeploy(created.id);
    expect(after.status).toBe("expired");
    expect(after.expiresAt).toBeUndefined();
  });

  test("M1-DEPLOY-012 two concurrent finalize calls both answer 200 and switch once", async () => {
    const created = await deploy({ "index.html": "hi" });
    const [a, b] = await Promise.all([
      finalize(created.id),
      finalize(created.id),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const list = (await (
      await t.call("GET", "/v1/sites/my-site/deploys", t.ana.token)
    ).json()) as { deploys: DeployJson[] };
    expect(list.deploys.filter((d) => d.id === created.id)).toHaveLength(1);
    expect(list.deploys[0]!.status).toBe("finalized");
  });

  test("M1-DEPLOY-013 the history lists newest first with statuses; only the last finalized is live", async () => {
    const { created: d1 } = await deployAndFinalize({ "a.txt": "1" });
    t.clock.advance(1);
    const d2 = (await (
      await create([entry("a.txt", "2")])
    ).json()) as DeployJson;
    t.clock.advance(1);
    const { created: d3 } = await deployAndFinalize({ "a.txt": "3" });
    const list = (await (
      await t.call("GET", "/v1/sites/my-site/deploys", t.ana.token)
    ).json()) as { deploys: DeployJson[] };
    expect(list.deploys.map((d) => [d.id, d.status])).toEqual([
      [d3.id, "finalized"],
      [d2.id, "superseded"],
      [d1.id, "finalized"],
    ]);
    for (const d of list.deploys) expect(d.createdBy).toBe(t.ana.id);
    expect(list.deploys.every((d) => !("uploads" in d))).toBe(true);
    const site = (await (
      await t.call("GET", "/v1/sites/my-site", t.ana.token)
    ).json()) as { liveDeployId: string };
    expect(site.liveDeployId).toBe(d3.id);
  });

  test("M1-DEPLOY-014 following nextCursor returns all 25 deploys exactly once", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 25; i++)
      ids.push(
        ((await (await create([entry("a.txt", `${i}`)])).json()) as DeployJson)
          .id,
      );
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const query = cursor
        ? `?limit=10&cursor=${encodeURIComponent(cursor)}`
        : "?limit=10";
      const res = await t.call(
        "GET",
        `/v1/sites/my-site/deploys${query}`,
        t.ana.token,
      );
      expect(res.status).toBe(200);
      const page = (await res.json()) as {
        deploys: DeployJson[];
        nextCursor?: string;
      };
      seen.push(...page.deploys.map((d) => d.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual(ids.reverse());
  });

  test("list parameters are validated", async () => {
    for (const q of [
      "?limit=0",
      "?limit=101",
      "?limit=abc",
      "?cursor=garbage",
    ]) {
      const res = await t.call(
        "GET",
        `/v1/sites/my-site/deploys${q}`,
        t.ana.token,
      );
      expect(res.status, q).toBe(400);
      expect(await code(res)).toBe("invalid_request");
    }
  });

  test("M1-DEPLOY-015 a deploy of another site answers 404 deploy_not_found", async () => {
    await t.call("POST", "/v1/sites", t.ana.token, { name: "other-site" });
    const created = await deploy({ "index.html": "x" }, "other-site");
    const get = await t.call(
      "GET",
      `/v1/sites/my-site/deploys/${created.id}`,
      t.ana.token,
    );
    expect(get.status).toBe(404);
    expect(await code(get)).toBe("deploy_not_found");
    const fin = await finalize(created.id, "my-site");
    expect(fin.status).toBe(404);
    expect(await code(fin)).toBe("deploy_not_found");
    expect(
      await code(
        await t.call("GET", "/v1/sites/my-site/deploys/not!valid", t.ana.token),
      ),
    ).toBe("deploy_not_found");
  });

  test("M1-DEPLOY-016 a duplicate path answers 400 duplicate_path naming it", async () => {
    const res = await create([
      entry("a.txt", "1"),
      entry("b.txt", "2"),
      entry("a.txt", "3"),
    ]);
    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorJson;
    expect(body.error.code).toBe("duplicate_path");
    expect(body.error.details).toEqual({ path: "a.txt" });
  });

  test("M1-DEPLOY-017 an empty files array answers 400 invalid_request", async () => {
    expect(await code(await create([]))).toBe("invalid_request");
    expect(
      await code(
        await t.call("POST", "/v1/sites/my-site/deploys", t.ana.token, {}),
      ),
    ).toBe("invalid_request");
  });

  test("M1-DEPLOY-018 a malformed hash answers 400 invalid_request", async () => {
    const good = sha("x");
    for (const hash of [
      good.toUpperCase(),
      good.slice(1),
      `${good.slice(1)}g`,
    ]) {
      expect(await code(await create([{ path: "a.txt", hash, size: 1 }]))).toBe(
        "invalid_request",
      );
    }
    for (const bad of [
      { path: "a.txt", hash: good },
      { path: "a.txt", hash: good, size: -1 },
      { path: "a.txt", hash: good, size: 1.5 },
      { path: "a.txt", hash: good, size: 1, extra: true },
      "a.txt",
    ]) {
      expect(await code(await create([bad]))).toBe("invalid_request");
    }
  });

  test("M1-PATH-001 invalid paths answer 400 invalid_path with the reason", async () => {
    const cases: Array<[string, string]> = [
      ["/index.html", "absolute"],
      ["a//b", "empty_segment"],
      ["a/", "empty_segment"],
      ["./a", "dot_segment"],
      ["a/./b", "dot_segment"],
      ["../a", "dot_segment"],
      ["a/../b", "dot_segment"],
      ["a\\b", "backslash"],
      ["a\u0000b", "control_character"],
      ["a\u001fb", "control_character"],
      ["a\u007fb", "control_character"],
      [`${"a/".repeat(512)}b`, "too_long"],
      ["x".repeat(256), "segment_too_long"],
      ["_ds/x", "reserved_prefix"],
    ];
    for (const [path, reason] of cases) {
      const res = await create([{ path, hash: sha("x"), size: 1 }]);
      expect(res.status, reason).toBe(400);
      const body = (await res.json()) as ErrorJson;
      expect(body.error.code).toBe("invalid_path");
      expect(body.error.details).toEqual({ path, reason });
    }
  });

  test("M1-PATH-002 and 003 unusual valid paths are accepted and served at the same path", async () => {
    const long = `${"abcdefghi/".repeat(102)}abcd`;
    const local = {
      ".well-known/security.txt": "contact",
      "assets/Logo.PNG": "png",
      "docs/español.html": "hola",
      [long]: "long",
      "_dsx/a.txt": "ok",
      "Index.html": "upper",
      "index.html": "lower",
    };
    await deployAndFinalize(local);
    for (const [path, content] of Object.entries(local))
      expect(servedText(path), path.slice(0, 30)).toBe(content);
  });

  test("M1-OWN-001 deploy routes on another user's site answer 404 site_not_found", async () => {
    const created = await deploy({ "index.html": "x" });
    const answers = [
      await create([entry("a.txt", "a")], "my-site", t.ben.token),
      await t.call("GET", "/v1/sites/my-site/deploys", t.ben.token),
      await t.call(
        "GET",
        `/v1/sites/my-site/deploys/${created.id}`,
        t.ben.token,
      ),
      await finalize(created.id, "my-site", t.ben.token),
      await create([entry("a.txt", "a")], "nobody-site", t.ben.token),
    ];
    for (const res of answers) {
      expect(res.status).toBe(404);
      expect(await code(res)).toBe("site_not_found");
    }
    expect((await getDeploy(created.id)).status).toBe("pending");
  });

  test("ownership is checked before the manifest", async () => {
    const res = await create("not a manifest", "my-site", t.ben.token);
    expect(res.status).toBe(404);
  });

  test("deleting a site expires its pending deploy, and nothing of it is served", async () => {
    const created = await deploy({ "index.html": "never" });
    expect(
      (await t.call("DELETE", "/v1/sites/my-site", t.ana.token)).status,
    ).toBe(204);
    expect(
      (await upload(created.uploads![0]!, "never")).status,
    ).toBeGreaterThanOrEqual(403);
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    expect((await finalize(created.id)).status).toBe(404);
    expect(servedText("index.html")).toBeUndefined();
  });
});
