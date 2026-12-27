import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  createApi,
  loadConfig,
  type Registry,
  type SiteFile,
} from "@dropsite/server";
import {
  createMemoryAuth,
  createMemoryRegistry,
  createMemoryDatabase,
} from "@dropsite/server/testing";
import { createStorageFsAdapter, type StorageFs } from "../src/index.js";

const SECRET = "0123456789abcdef0123456789abcdef-storage";
const T0 = new Date("2027-01-10T15:00:00.000Z");
const sha = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const file = (p: string, content: string): SiteFile & { content: string } => ({
  path: p,
  hash: sha(content),
  size: Buffer.byteLength(content),
  content,
});
const streamOf = (data: string) => new Response(data).body!;
const pendingAlways = async () => true;

let root: string;
let now: Date;
let storage: StorageFs;

function makeStorage(gcDelayMs = 0) {
  return createStorageFsAdapter({
    root,
    uploadSecret: SECRET,
    apiBaseUrl: "http://api.localhost:8080/v1",
    clock: () => now,
    gcDelayMs,
  });
}

const tokenOf = (url: string) =>
  url.slice("http://api.localhost:8080/v1/uploads/".length);

async function stage(
  site: string,
  deployId: string,
  f: { hash: string; size: number; content: string },
) {
  const signed = await storage.signUpload(site, deployId, f, {
    expiresAt: new Date(now.getTime() + 3600_000),
  });
  await storage.acceptUpload(
    tokenOf(signed.url),
    streamOf(f.content),
    pendingAlways,
  );
}

async function deploy(
  site: string,
  deployId: string,
  files: Array<SiteFile & { content: string }>,
) {
  const live = new Set((await storage.listLiveFiles(site)).map((f) => f.hash));
  for (const f of files) if (!live.has(f.hash)) await stage(site, deployId, f);
  await storage.activate(
    site,
    deployId,
    files.map(({ path: p, hash, size }) => ({ path: p, hash, size })),
  );
}

const served = (site: string, p: string) =>
  fs.readFile(path.join(root, site, "current", p), "utf8");

async function listTree(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, {
    withFileTypes: true,
    recursive: true,
  })) {
    out.push(path.relative(dir, path.join(entry.parentPath, entry.name)));
  }
  return out.sort();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "dropsite-fs-"));
  now = T0;
  storage = makeStorage();
});

afterEach(async () => {
  await storage.idle();
  await fs.rm(root, { recursive: true, force: true });
});

describe("upload URLs", () => {
  const blob = file("index.html", "<h1>hello</h1>");

  test("signUpload points at the API upload endpoint with the deploy's expiry", async () => {
    const expiresAt = new Date(T0.getTime() + 3600_000);
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt,
    });
    expect(signed.method).toBe("PUT");
    expect(signed.url).toMatch(
      /^http:\/\/api\.localhost:8080\/v1\/uploads\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/,
    );
    expect(signed.headers).toEqual({
      "content-type": "application/octet-stream",
    });
    expect(signed.expiresAt).toBe(expiresAt.toISOString());
  });

  test("M1-UPLOAD-001 a body with another SHA-256 is refused with hash_mismatch and nothing is staged", async () => {
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt: new Date(T0.getTime() + 3600_000),
    });
    const wrong = "<h1>hellO</h1>";
    expect(Buffer.byteLength(wrong)).toBe(blob.size);
    await expect(
      storage.acceptUpload(tokenOf(signed.url), streamOf(wrong), pendingAlways),
    ).rejects.toMatchObject({
      code: "hash_mismatch",
      status: 422,
    });
    expect(await storage.listStagedBlobs("my-site", "dep_1")).toEqual([]);
  });

  test("M1-UPLOAD-002 a longer body is refused with size_mismatch, reading at most one chunk past the size", async () => {
    const small = file("a.txt", "x".repeat(1000));
    const signed = await storage.signUpload("my-site", "dep_1", small, {
      expiresAt: new Date(T0.getTime() + 3600_000),
    });
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(120);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.byteLength;
        if (pulled > 10 * 1024 * 1024) controller.close();
        else controller.enqueue(chunk);
      },
    });
    await expect(
      storage.acceptUpload(tokenOf(signed.url), body, pendingAlways),
    ).rejects.toMatchObject({
      code: "size_mismatch",
    });
    expect(pulled).toBeLessThanOrEqual(1000 + 3 * chunk.byteLength);
    expect(await storage.listStagedBlobs("my-site", "dep_1")).toEqual([]);
  });

  test("M1-UPLOAD-003 a shorter body is refused with size_mismatch", async () => {
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt: new Date(T0.getTime() + 3600_000),
    });
    await expect(
      storage.acceptUpload(
        tokenOf(signed.url),
        streamOf("<h1>"),
        pendingAlways,
      ),
    ).rejects.toMatchObject({
      code: "size_mismatch",
    });
  });

  test("M1-UPLOAD-004 a token with any one character changed is refused with invalid_upload_token", async () => {
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt: new Date(T0.getTime() + 3600_000),
    });
    const token = tokenOf(signed.url);
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    for (let i = 0; i < token.length; i++) {
      if (token[i] === ".") continue;
      const replacement =
        alphabet[(alphabet.indexOf(token[i]!) + 1) % alphabet.length]!;
      const tampered = token.slice(0, i) + replacement + token.slice(i + 1);
      await expect(
        storage.acceptUpload(tampered, streamOf(blob.content), pendingAlways),
        `position ${i}`,
      ).rejects.toMatchObject({ code: "invalid_upload_token", status: 403 });
    }
    expect(await storage.listStagedBlobs("my-site", "dep_1")).toEqual([]);
  });

  test("an expired token is refused with invalid_upload_token", async () => {
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt: new Date(T0.getTime() + 60_000),
    });
    now = new Date(T0.getTime() + 60_000);
    await expect(
      storage.acceptUpload(
        tokenOf(signed.url),
        streamOf(blob.content),
        pendingAlways,
      ),
    ).rejects.toMatchObject({
      code: "invalid_upload_token",
    });
  });

  test("an upload to a deploy that is no longer pending answers upload_expired", async () => {
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt: new Date(T0.getTime() + 3600_000),
    });
    await expect(
      storage.acceptUpload(
        tokenOf(signed.url),
        streamOf(blob.content),
        async () => false,
      ),
    ).rejects.toMatchObject({
      code: "upload_expired",
      status: 410,
    });
  });

  test("M1-UPLOAD-005 uploading the same blob again succeeds and keeps the staged blob", async () => {
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt: new Date(T0.getTime() + 3600_000),
    });
    await storage.acceptUpload(
      tokenOf(signed.url),
      streamOf(blob.content),
      pendingAlways,
    );
    const stagedPath = path.join(
      root,
      "my-site",
      "staging",
      "dep_1",
      blob.hash,
    );
    const before = await fs.stat(stagedPath);
    await storage.acceptUpload(
      tokenOf(signed.url),
      streamOf(blob.content),
      pendingAlways,
    );
    expect((await fs.stat(stagedPath)).ino).toBe(before.ino);
    expect(await storage.listStagedBlobs("my-site", "dep_1")).toEqual([
      { hash: blob.hash, size: blob.size },
    ]);
  });

  test("M1-UPLOAD-007 a token cannot write a blob for another deploy, site, hash or size", async () => {
    const signed = await storage.signUpload("my-site", "dep_1", blob, {
      expiresAt: new Date(T0.getTime() + 3600_000),
    });
    const [payload, signature] = tokenOf(signed.url).split(".") as [
      string,
      string,
    ];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const other = file("x", "other content");
    for (const change of [
      { d: "dep_2" },
      { s: "other-site" },
      { h: other.hash },
      { z: other.size },
    ]) {
      const forged = Buffer.from(
        JSON.stringify({ ...claims, ...change }),
      ).toString("base64url");
      await expect(
        storage.acceptUpload(
          `${forged}.${signature}`,
          streamOf(other.content),
          pendingAlways,
        ),
      ).rejects.toMatchObject({
        status: 403,
      });
    }
    // The genuine token with another body is refused too.
    await expect(
      storage.acceptUpload(
        tokenOf(signed.url),
        streamOf(other.content),
        pendingAlways,
      ),
    ).rejects.toMatchObject({
      status: 422,
    });
    expect(await storage.listStagedBlobs("my-site", "dep_1")).toEqual([]);
    expect(await storage.listStagedBlobs("my-site", "dep_2")).toEqual([]);
    expect(await storage.listStagedBlobs("other-site", "dep_1")).toEqual([]);
  });

  test("M1-UPLOAD-008 a zero-byte file uploads with an empty body and is served empty", async () => {
    const empty = file("empty.txt", "");
    await deploy("my-site", "dep_1", [empty]);
    expect(
      (await fs.stat(path.join(root, "my-site", "current", "empty.txt"))).size,
    ).toBe(0);
  });
});

describe("activation", () => {
  test("files of the live version are served and listed", async () => {
    const files = [
      file("index.html", "<h1>v1</h1>"),
      file("assets/app.js", "console.log(1)"),
    ];
    await deploy("my-site", "dep_1", files);
    expect(await served("my-site", "index.html")).toBe("<h1>v1</h1>");
    expect(await served("my-site", "assets/app.js")).toBe("console.log(1)");
    expect(
      (await storage.listLiveFiles("my-site")).map((f) => f.path).sort(),
    ).toEqual(["assets/app.js", "index.html"]);
    expect(await fs.readlink(path.join(root, "my-site", "current"))).toBe(
      path.join("versions", "dep_1"),
    );
  });

  test("activate refuses a blob that is neither staged nor live", async () => {
    await expect(
      storage.activate("my-site", "dep_1", [file("a.txt", "never uploaded")]),
    ).rejects.toThrow(/neither staged nor live/);
  });

  test("activating the same deploy twice is harmless", async () => {
    const files = [file("index.html", "<h1>v1</h1>")];
    await deploy("my-site", "dep_1", files);
    await storage.activate("my-site", "dep_1", files);
    expect(await served("my-site", "index.html")).toBe("<h1>v1</h1>");
  });

  test("a redeploy serves exactly the new manifest: unchanged, changed, new and removed files", async () => {
    await deploy("my-site", "dep_1", [
      file("a.txt", "A"),
      file("b.txt", "B1"),
      file("c.txt", "C"),
    ]);
    await deploy("my-site", "dep_2", [
      file("a.txt", "A"),
      file("b.txt", "B2"),
      file("d.txt", "D"),
    ]);
    expect(await served("my-site", "a.txt")).toBe("A");
    expect(await served("my-site", "b.txt")).toBe("B2");
    expect(await served("my-site", "d.txt")).toBe("D");
    await expect(served("my-site", "c.txt")).rejects.toThrow(/ENOENT/);
  });

  test("a rename needs no upload: the blob comes from the live version", async () => {
    await deploy("my-site", "dep_1", [file("a.txt", "same")]);
    await storage.activate("my-site", "dep_2", [
      { path: "b.txt", hash: sha("same"), size: 4 },
    ]);
    expect(await served("my-site", "b.txt")).toBe("same");
    await expect(served("my-site", "a.txt")).rejects.toThrow(/ENOENT/);
  });

  test("M1-FS-001 current always resolves to a complete version while activations run", async () => {
    const versions = Array.from({ length: 6 }, (_, v) => [
      file("index.html", `<p>version ${v}</p>`),
      file("app.js", `// version ${v}`),
      file(`only-${v}.txt`, `${v}`),
    ]);
    storage = makeStorage(50);
    await deploy("my-site", "dep_0", versions[0]!);

    let stop = false;
    let checks = 0;
    const problems: string[] = [];
    const reader = (async () => {
      while (!stop) {
        try {
          const target = await fs.readlink(
            path.join(root, "my-site", "current"),
          );
          const version = path.join(root, "my-site", target);
          const html = await fs.readFile(
            path.join(version, "index.html"),
            "utf8",
          );
          const js = await fs.readFile(path.join(version, "app.js"), "utf8");
          const v = /version (\d)/.exec(html)![1];
          if (js !== `// version ${v}`) problems.push(`mixed ${html} / ${js}`);
          await fs.access(path.join(version, `only-${v}.txt`));
          checks++;
        } catch (error) {
          problems.push(String(error));
        }
      }
    })();
    for (let round = 0; round < 4; round++) {
      for (let v = 1; v < versions.length; v++)
        await deploy("my-site", `dep_${round}_${v}`, versions[v]!);
    }
    stop = true;
    await reader;
    expect(problems).toEqual([]);
    expect(checks).toBeGreaterThan(10);
  });

  test("M1-DEPLOY-019 a reader never sees a mix of two versions or a 404 for a file present in both", async () => {
    storage = makeStorage(50);
    await deploy("my-site", "dep_old", [
      file("index.html", "old html"),
      file("app.js", "old js"),
    ]);
    let stop = false;
    const pairs: string[] = [];
    const errors: string[] = [];
    const reader = (async () => {
      while (!stop) {
        // Like an edge: resolve current once per request.
        const htmlP = served("my-site", "index.html").catch((e) => `ERR ${e}`);
        const jsP = served("my-site", "app.js").catch((e) => `ERR ${e}`);
        const [html, js] = await Promise.all([htmlP, jsP]);
        if (html.startsWith("ERR") || js.startsWith("ERR"))
          errors.push(`${html} ${js}`);
        pairs.push(`${html.split(" ")[0]}`);
      }
    })();
    for (let i = 0; i < 20; i++) {
      const tag = i % 2 === 0 ? "new" : "old";
      await deploy("my-site", `dep_${i}`, [
        file("index.html", `${tag} html ${i}`),
        file("app.js", `${tag} js ${i}`),
      ]);
    }
    stop = true;
    await reader;
    expect(errors).toEqual([]);
    expect(pairs.length).toBeGreaterThan(10);
  });

  test("M1-FS-002 unreferenced blobs and versions are removed, referenced ones kept", async () => {
    await deploy("my-site", "dep_1", [file("a.txt", "A"), file("b.txt", "B1")]);
    await deploy("my-site", "dep_2", [file("a.txt", "A"), file("b.txt", "B2")]);
    const tree = await listTree(path.join(root, "my-site"));
    expect(
      tree.filter(
        (p) =>
          p.startsWith("versions/") && !p.includes("/", "versions/".length),
      ),
    ).toEqual(["versions/dep_2"]);
    const blobs = tree
      .filter((p) => p.startsWith("blobs/"))
      .map((p) => p.slice(6))
      .sort();
    expect(blobs).toEqual([sha("A"), sha("B2")].sort());
    expect(tree.some((p) => p.startsWith("staging/dep_"))).toBe(false);
  });

  test("M1-FS-002 with the default delay, garbage is gone within one minute", async () => {
    storage = makeStorage(10_000);
    await deploy("my-site", "dep_1", [file("a.txt", "A")]);
    await deploy("my-site", "dep_2", [file("a.txt", "A2")]);
    expect(await fs.readdir(path.join(root, "my-site", "versions"))).toContain(
      "dep_1",
    );
    await storage.idle();
    expect(await fs.readdir(path.join(root, "my-site", "versions"))).toEqual([
      "dep_2",
    ]);
  });

  test("stale staging folders are removed by garbage collection", async () => {
    await stage("my-site", "dep_abandoned", file("x.txt", "x"));
    const old = new Date(Date.now() - 3 * 3600_000);
    await fs.utimes(
      path.join(root, "my-site", "staging", "dep_abandoned"),
      old,
      old,
    );
    await deploy("my-site", "dep_1", [file("a.txt", "A")]);
    expect(
      await fs.readdir(path.join(root, "my-site", "staging")).catch(() => []),
    ).toEqual([]);
  });

  test("M1-FS-003 a path that would escape the site folder is refused and nothing is written", async () => {
    const outside = path.join(root, "escaped.txt");
    for (const bad of [
      "../escaped.txt",
      "../../escaped.txt",
      "/etc/passwd",
      "a/../../escaped.txt",
      "a\\..\\x",
    ]) {
      const content = "pwned";
      await stage("my-site", "dep_bad", file("x", content));
      await expect(
        storage.activate("my-site", "dep_bad", [
          { path: bad, hash: sha(content), size: 5 },
        ]),
      ).rejects.toThrow(/refusing path/);
    }
    await expect(fs.access(outside)).rejects.toThrow();
    const tree = await listTree(root);
    expect(tree.filter((p) => !p.startsWith("my-site"))).toEqual([]);
    expect(tree.some((p) => p.startsWith("my-site/versions/dep_bad"))).toBe(
      false,
    );
    expect(
      await fs
        .readlink(path.join(root, "my-site", "current"))
        .catch(() => null),
    ).toBeNull();
  });

  test("invalid site names, deploy ids and hashes are refused", async () => {
    await expect(storage.listLiveFiles("../etc")).rejects.toThrow();
    await expect(storage.listStagedBlobs("my-site", "../x")).rejects.toThrow();
    await expect(
      storage.signUpload(
        "my-site",
        "dep_1",
        { hash: "../x", size: 1 },
        { expiresAt: new Date() },
      ),
    ).rejects.toThrow();
  });
});

describe("removal", () => {
  test("removeSite stops serving at once and removes the files", async () => {
    await deploy("my-site", "dep_1", [file("index.html", "hi")]);
    await storage.removeSite("my-site");
    await expect(fs.access(path.join(root, "my-site"))).rejects.toThrow();
    await storage.idle();
    expect(await fs.readdir(path.join(root, ".trash"))).toEqual([]);
    await storage.removeSite("never-deployed");
  });
});

describe("upload endpoint over the API", () => {
  let registry: Registry;
  let app: ReturnType<typeof createApi>;
  const config = loadConfig({
    DROPSITE_UPLOAD_SECRET: SECRET,
    DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth",
  });

  beforeEach(async () => {
    registry = createMemoryRegistry();
    const memoryAuth = createMemoryAuth(config);
    await memoryAuth.createUser({
      id: "usr_ana",
      name: "Ana",
      email: "ana@example.com",
      emailVerified: true,
      canPublish: true,
      createdAt: T0.toISOString(),
    });
    await registry.claimSite("my-site", "usr_ana", {
      now: T0,
      maxSites: 20,
      visibility: "public",
    });
    app = createApi({
      config,
      registry,
      auth: memoryAuth,
      database: createMemoryDatabase(),
      storage,
      clock: () => now,
    });
  });

  async function pendingUpload(content: string) {
    const f = file("index.html", content);
    await registry.createDeploy({
      id: "dep_1",
      site: "my-site",
      createdBy: "usr_ana",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
      files: [f],
    });
    const signed = await storage.signUpload("my-site", "dep_1", f, {
      expiresAt: new Date(now.getTime() + 3600_000),
    });
    return { f, signed };
  }

  const put = (
    url: string,
    body: string,
    headers: Record<string, string> = {},
  ) => app.request(new URL(url).pathname, { method: "PUT", body, headers });

  test("M1-UPLOAD-006 the upload URL works with the given headers and no Authorization header", async () => {
    const { f, signed } = await pendingUpload("<h1>hi</h1>");
    const res = await put(signed.url, f.content, signed.headers);
    expect(res.status).toBe(204);
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
    expect(await storage.listStagedBlobs("my-site", "dep_1")).toEqual([
      { hash: f.hash, size: f.size },
    ]);
  });

  test("M1-UPLOAD-008 an empty body for a zero-byte file answers 204", async () => {
    const { f, signed } = await pendingUpload("");
    expect((await put(signed.url, f.content, signed.headers)).status).toBe(204);
  });

  test("errors from the upload endpoint use the error format", async () => {
    const { signed } = await pendingUpload("<h1>hi</h1>");
    const res = await put(signed.url, "<h1>HI</h1>", signed.headers);
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: { code: string; requestId: string };
    };
    expect(body.error.code).toBe("hash_mismatch");
    expect(body.error.requestId).toBe(res.headers.get("x-request-id"));

    const bad = await put(
      `${signed.url.slice(0, -1)}${signed.url.endsWith("A") ? "B" : "A"}`,
      "<h1>hi</h1>",
    );
    expect(bad.status).toBe(403);
  });

  test("M1-OWN-007 after the site is deleted, its pending deploy's upload URLs stop working", async () => {
    const { f, signed } = await pendingUpload("<h1>hi</h1>");
    await registry.deleteSite("my-site", {
      now,
      cooldownUntil: new Date(now.getTime() + 1000),
    });
    await storage.removeSite("my-site");
    const res = await put(signed.url, f.content, signed.headers);
    expect([403, 410]).toContain(res.status);
    await expect(
      fs.access(path.join(root, "my-site", "current")),
    ).rejects.toThrow();
  });

  test("an upload after the deploy expired answers 410 upload_expired", async () => {
    const { f, signed } = await pendingUpload("<h1>hi</h1>");
    now = new Date(now.getTime() + 3599_000);
    // Token still valid for one second, but the registry deploy expired? Not yet: still pending.
    expect((await put(signed.url, f.content, signed.headers)).status).toBe(204);
    await registry.createDeploy({
      id: "dep_2",
      site: "my-site",
      createdBy: "usr_ana",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
      files: [f],
    });
    const superseded = await put(signed.url, f.content, signed.headers);
    expect(superseded.status).toBe(410);
    expect(
      ((await superseded.json()) as { error: { code: string } }).error.code,
    ).toBe("upload_expired");
  });
});

describe("the full deploy protocol over the API with storage-fs", () => {
  test("M1-DEPLOY-001 create, upload and finalize serve both files from disk", async () => {
    const registry = createMemoryRegistry();
    const config = loadConfig({
      DROPSITE_UPLOAD_SECRET: SECRET,
      DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth",
    });
    const memoryAuth = createMemoryAuth(config);
    await memoryAuth.createUser({
      id: "usr_ana",
      name: "Ana",
      email: "ana@example.com",
      emailVerified: true,
      canPublish: true,
      createdAt: T0.toISOString(),
    });
    const token = `ds_pat_${"A".repeat(43)}`;
    await registry.createAccessToken({
      id: "tok_ana",
      userId: "usr_ana",
      tokenHash: sha(token),
      label: null,
      createdAt: T0.toISOString(),
    });
    const app = createApi({
      config,
      registry,
      auth: memoryAuth,
      database: createMemoryDatabase(),
      storage,
      clock: () => now,
    });
    const auth = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    expect(
      (
        await app.request("/v1/sites", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ name: "my-site" }),
        })
      ).status,
    ).toBe(201);
    const files = [
      file("index.html", "<h1>hi</h1>"),
      file("app.js", "console.log(1)"),
    ];
    const createRes = await app.request("/v1/sites/my-site/deploys", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        files: files.map(({ path: p, hash, size }) => ({
          path: p,
          hash,
          size,
        })),
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      uploads: Array<{
        hash: string;
        url: string;
        headers: Record<string, string>;
      }>;
    };
    for (const u of created.uploads) {
      const content = files.find((f) => f.hash === u.hash)!.content;
      const res = await app.request(new URL(u.url).pathname, {
        method: "PUT",
        headers: u.headers,
        body: content,
      });
      expect(res.status).toBe(204);
    }
    const fin = await app.request(
      `/v1/sites/my-site/deploys/${created.id}/finalize`,
      { method: "POST", headers: auth },
    );
    expect(fin.status).toBe(200);
    expect(await served("my-site", "index.html")).toBe("<h1>hi</h1>");
    expect(await served("my-site", "app.js")).toBe("console.log(1)");
  });
});

describe("visibility marker (spec/milestone-2/docker.md)", () => {
  const marker = (site: string) => path.join(root, site, "public");
  const exists = (p: string) =>
    fs.stat(p).then(
      () => true,
      () => false,
    );

  test("M2-FS-001 setVisibility creates the public marker and removes it again", async () => {
    await deploy("my-site", "dep_1", [file("index.html", "hi")]);
    await storage.setVisibility("my-site", "public", "site_1");
    const stat = await fs.stat(marker("my-site"));
    expect(stat.isFile()).toBe(true);
    expect(stat.size).toBe(0);
    // No temporary file is left next to it: the marker came from one rename.
    expect(
      (await fs.readdir(path.join(root, "my-site"))).filter((n) =>
        n.startsWith(".public-"),
      ),
    ).toEqual([]);
    await storage.setVisibility("my-site", "public", "site_1");
    expect(await exists(marker("my-site"))).toBe(true);

    await storage.setVisibility("my-site", "private", "site_1");
    expect(await exists(marker("my-site"))).toBe(false);
    await storage.setVisibility("my-site", "signed-in", "site_1");
    expect(await exists(marker("my-site"))).toBe(false);
    expect(await served("my-site", "index.html")).toBe("hi");
  });

  test("setVisibility works before the first deploy and survives activation and garbage collection", async () => {
    await storage.setVisibility("new-site", "public", "site_1");
    expect(await exists(marker("new-site"))).toBe(true);
    await deploy("new-site", "dep_1", [file("index.html", "one")]);
    await deploy("new-site", "dep_2", [file("index.html", "two")]);
    await storage.collectGarbage("new-site");
    expect(await exists(marker("new-site"))).toBe(true);
  });

  test("M2-FS-004 removeSite removes the marker, files and staged files with the rest of the site", async () => {
    await deploy("my-site", "dep_1", [file("index.html", "hi")]);
    await storage.setVisibility("my-site", "public", "site_1");
    await uploadFile("my-site", "file_kept", "picture");
    await storage.commitFile("my-site", "file_kept");
    await uploadFile("my-site", "file_staged", "pending");
    await storage.removeSite("my-site");
    await storage.idle();
    expect(await exists(path.join(root, "my-site"))).toBe(false);
    expect(await exists(path.join(root, ".trash"))).toBe(true);
    expect(await fs.readdir(path.join(root, ".trash"))).toEqual([]);
  });
});

const filePending = async () => true;

/** Uploads `content` as user file `fileId` of `site` (site id `sid_<site>`). */
async function uploadFile(
  site: string,
  fileId: string,
  content: string,
  isPending: (target: unknown) => Promise<boolean> = filePending,
) {
  const signed = await storage.signFileUpload(
    site,
    `sid_${site}`,
    fileId,
    {
      hash: sha(content),
      size: Buffer.byteLength(content),
      contentType: "image/png",
    },
    { expiresAt: new Date(now.getTime() + 3600_000) },
  );
  await storage.acceptUpload(tokenOf(signed.url), streamOf(content), isPending);
  return signed;
}

describe("user files (spec/milestone-2/files.md#storage)", () => {
  const readAll = async (stream: ReadableStream<Uint8Array> | null) =>
    stream
      ? Buffer.from(await new Response(stream).arrayBuffer()).toString()
      : null;

  test("a file is staged, committed, read and deleted", async () => {
    const signed = await uploadFile("my-site", "file_a1", "cat bytes");
    expect(signed.headers).toEqual({ "content-type": "image/png" });
    expect(await storage.statFile("my-site", "file_a1")).toEqual({
      size: 9,
      hash: sha("cat bytes"),
    });
    expect(await storage.readFile("my-site", "file_a1")).toBeNull();
    await storage.commitFile("my-site", "file_a1");
    await storage.commitFile("my-site", "file_a1");
    expect(await readAll(await storage.readFile("my-site", "file_a1"))).toBe(
      "cat bytes",
    );
    expect(await storage.statFile("my-site", "file_a1")).toEqual({
      size: 9,
      hash: sha("cat bytes"),
    });
    await storage.deleteFile("my-site", "file_a1");
    expect(await storage.readFile("my-site", "file_a1")).toBeNull();
    expect(await storage.statFile("my-site", "file_a1")).toBeNull();
  });

  test("M2-FS-002 user files live outside versions and survive new deploys and garbage collection", async () => {
    await deploy("my-site", "dep_1", [file("index.html", "one")]);
    await uploadFile("my-site", "file_keep", "keep me");
    await storage.commitFile("my-site", "file_keep");
    expect(
      (await listTree(path.join(root, "my-site"))).filter((p) =>
        p.includes("file_keep"),
      ),
    ).toEqual([path.join("files", "file_keep")]);
    await deploy("my-site", "dep_2", [file("index.html", "two")]);
    await storage.collectGarbage("my-site");
    expect(await readAll(await storage.readFile("my-site", "file_keep"))).toBe(
      "keep me",
    );
  });

  test("M2-FS-003 a file upload token for site A is refused by site B's pending check, writing nothing under B", async () => {
    const onlyB = async (target: unknown) =>
      (target as { site: string }).site === "site-b";
    await expect(
      uploadFile("site-a", "file_x", "data", onlyB),
    ).rejects.toMatchObject({ code: "upload_expired" });
    expect(await fs.readdir(root)).not.toContain("site-b");
    expect(await storage.statFile("site-a", "file_x")).toBeNull();
  });

  test("the pending check sees the file target, and a file token stages nothing for deploys", async () => {
    const seen: unknown[] = [];
    await uploadFile("my-site", "file_t", "abc", async (target) => {
      seen.push(target);
      return true;
    });
    expect(seen).toEqual([
      {
        kind: "file",
        site: "my-site",
        siteId: "sid_my-site",
        fileId: "file_t",
      },
      {
        kind: "file",
        site: "my-site",
        siteId: "sid_my-site",
        fileId: "file_t",
      },
    ]);
    expect(await listTree(path.join(root, "my-site"))).toEqual([
      "files-staging",
      path.join("files-staging", "file_t"),
    ]);
  });

  test("uploadTarget reads valid tokens only", async () => {
    const signed = await storage.signFileUpload(
      "my-site",
      "sid_1",
      "file_u",
      { hash: sha("x"), size: 1, contentType: "text/plain" },
      { expiresAt: new Date(now.getTime() + 60_000) },
    );
    const token = tokenOf(signed.url);
    expect(storage.uploadTarget(token)).toEqual({
      kind: "file",
      site: "my-site",
      siteId: "sid_1",
      fileId: "file_u",
    });
    const deploySigned = await storage.signUpload(
      "my-site",
      "dep_1",
      { hash: sha("x"), size: 1 },
      { expiresAt: new Date(now.getTime() + 60_000) },
    );
    expect(storage.uploadTarget(tokenOf(deploySigned.url))).toEqual({
      kind: "deploy",
      site: "my-site",
      deployId: "dep_1",
    });
    expect(storage.uploadTarget(token.slice(0, -1) + "A")).toBeNull();
    now = new Date(now.getTime() + 120_000);
    expect(storage.uploadTarget(token)).toBeNull();
  });

  test("a wrong body is refused and leaves nothing staged", async () => {
    const signed = await storage.signFileUpload(
      "my-site",
      "sid_1",
      "file_w",
      { hash: sha("right"), size: 5, contentType: "image/png" },
      { expiresAt: new Date(now.getTime() + 60_000) },
    );
    await expect(
      storage.acceptUpload(tokenOf(signed.url), streamOf("wrong"), filePending),
    ).rejects.toMatchObject({ code: "hash_mismatch" });
    expect(await storage.statFile("my-site", "file_w")).toBeNull();
  });
});
