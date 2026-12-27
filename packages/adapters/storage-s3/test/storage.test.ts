import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import type { SiteFile } from "@dropsite/server";
import {
  SESSION_KEY,
  createStorageS3Adapter,
  objectPath,
  servedHeaders,
  type EdgeSite,
  type EdgeStore,
  type ObjectStore,
  type PresignRequest,
  type StorageS3,
} from "../src/index.js";

interface Fake {
  bytes: string;
  contentType: string;
  cacheControl?: string;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A bucket in memory that records presigned requests. */
function fakeBucket() {
  const objects = new Map<string, Fake>();
  const presigned: (PresignRequest & { key: string })[] = [];
  let copiesLeft = Infinity;
  const store: ObjectStore = {
    async presignPut(key, request) {
      presigned.push({ key, ...request });
      return {
        url: `https://bucket.example.com/${key}?signature=x`,
        headers: { "content-type": request.contentType },
      };
    },
    async head(key) {
      const object = objects.get(key);
      return object
        ? { size: object.bytes.length, sha256: sha(object.bytes) }
        : null;
    },
    async list(prefix) {
      return [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, o]) => ({ key, size: o.bytes.length }));
    },
    async copy(from, to, headers) {
      if (copiesLeft-- <= 0) throw new Error("S3 is down");
      const source = objects.get(from);
      if (!source) throw new Error(`no such key: ${from}`);
      objects.set(to, { bytes: source.bytes, ...headers });
    },
    async put(key, body, contentType) {
      objects.set(key, {
        bytes: Buffer.from(body).toString("utf8"),
        contentType,
      });
    },
    async get(key) {
      const object = objects.get(key);
      return object ? new Response(object.bytes).body : null;
    },
    async delete(keys) {
      for (const key of keys) objects.delete(key);
    },
  };
  return {
    store,
    objects,
    presigned,
    failAfterCopies: (n: number) => {
      copiesLeft = n;
    },
  };
}

function fakeEdge() {
  const entries = new Map<string, string>();
  const store: EdgeStore = {
    get: async (key) => entries.get(key) ?? null,
    put: async (key, value) => void entries.set(key, value),
    delete: async (key) => void entries.delete(key),
    keys: async () => [...entries.keys()],
  };
  return { store, entries };
}

const NOW = new Date("2027-01-10T15:00:00.000Z");
let bucket: ReturnType<typeof fakeBucket>;
let edge: ReturnType<typeof fakeEdge>;
let storage: StorageS3;

beforeEach(() => {
  bucket = fakeBucket();
  edge = fakeEdge();
  storage = createStorageS3Adapter({
    objects: bucket.store,
    edge: edge.store,
    sessionKey: "a2V5",
    clock: () => NOW,
  });
});

const entry = (name: string) => JSON.parse(edge.entries.get(name)!) as unknown;

/** Uploads what a client would and activates the version. */
async function deploy(deployId: string, content: Record<string, string>) {
  const files: SiteFile[] = Object.entries(content).map(([path, text]) => ({
    path,
    hash: sha(text),
    size: text.length,
  }));
  const live = new Set(
    (await storage.listLiveFiles("my-site")).map((f) => f.hash),
  );
  for (const [path, text] of Object.entries(content))
    if (!live.has(sha(text)))
      bucket.objects.set(`staging/my-site/${deployId}/${sha(text)}`, {
        bytes: text,
        contentType: path,
      });
  await storage.activate("my-site", deployId, files);
}

const versions = () => [
  ...new Set(
    [...bucket.objects.keys()]
      .filter((k) => k.startsWith("sites/my-site/"))
      .map((k) => k.split("/")[2]),
  ),
];

describe("storage-s3", () => {
  beforeEach(async () => {
    await storage.setVisibility("my-site", "private", "site_1");
  });

  test("M3-STORAGE-001 a presigned upload signs the key, type, length and SHA-256, and expires with its deploy", async () => {
    const expiresAt = new Date(NOW.getTime() + 3600_000);
    const signed = await storage.signUpload(
      "my-site",
      "dep_1",
      { hash: sha("hi"), size: 2 },
      { expiresAt },
    );
    await storage.signFileUpload(
      "my-site",
      "site_1",
      "file_1",
      { hash: sha("cat"), size: 3, contentType: "image/png" },
      { expiresAt },
    );
    expect(bucket.presigned).toEqual([
      {
        key: `staging/my-site/dep_1/${sha("hi")}`,
        contentType: "application/octet-stream",
        size: 2,
        sha256: sha("hi"),
        expiresInSeconds: 3600,
      },
      {
        key: "files-staging/my-site/file_1",
        contentType: "image/png",
        size: 3,
        sha256: sha("cat"),
        expiresInSeconds: 3600,
      },
    ]);
    expect(signed).toMatchObject({
      method: "PUT",
      expiresAt: expiresAt.toISOString(),
    });
  });

  test("activate copies the version with its headers and then switches", async () => {
    const long = `${"d".repeat(200)}/`.repeat(5) + "x.css";
    await deploy("dep_1", { "index.html": "home", [long]: "body{}" });
    expect(bucket.objects.get("sites/my-site/dep_1/index.html")).toEqual({
      bytes: "home",
      ...servedHeaders("index.html"),
    });
    expect(
      bucket.objects.get(`sites/my-site/dep_1/_ds/long/${sha(long)}`),
    ).toMatchObject({ contentType: "text/css; charset=utf-8" });
    expect(objectPath(long)).toBe(`_ds/long/${sha(long)}`);
    expect(entry("my-site")).toEqual({ id: "site_1", v: "dep_1", pub: false });
    expect((await storage.listLiveFiles("my-site")).map((f) => f.path)).toEqual(
      ["index.html", long],
    );
  });

  test("M3-STORAGE-003 an activate that fails midway keeps the previous version live, and repeating it succeeds", async () => {
    await deploy("dep_1", { "index.html": "one", "a.txt": "a" });
    bucket.failAfterCopies(1);
    await expect(
      deploy("dep_2", { "index.html": "two", "b.txt": "b" }),
    ).rejects.toThrow("S3 is down");
    expect(entry("my-site")).toMatchObject({ v: "dep_1" });
    bucket.failAfterCopies(Infinity);
    await deploy("dep_2", { "index.html": "two", "b.txt": "b" });
    expect(entry("my-site")).toMatchObject({ v: "dep_2" });
    // Repeating a finished activate changes nothing.
    await storage.activate("my-site", "dep_2", []);
    expect(await storage.listLiveFiles("my-site")).toHaveLength(2);
  });

  test("M3-STORAGE-004 after three deploys the live and previous versions exist and the first is gone", async () => {
    await deploy("dep_1", { "index.html": "one", "keep.txt": "same" });
    await deploy("dep_2", { "index.html": "two", "keep.txt": "same" });
    await deploy("dep_3", { "index.html": "three", "keep.txt": "same" });
    expect(versions()).toEqual(["dep_2", "dep_3"]);
    expect([...bucket.objects.keys()]).not.toContain(
      "manifests/my-site/dep_1.json",
    );
    expect(bucket.objects.get("sites/my-site/dep_3/keep.txt")?.bytes).toBe(
      "same",
    );
  });

  /** The registry's sites as `sync` reads them, with a lock that records. */
  function source(sites: Record<string, EdgeSite>, names = Object.keys(sites)) {
    const locked: string[] = [];
    return {
      names,
      locked,
      getSite: async (name: string) => sites[name] ?? null,
      lock: async <T>(name: string, fn: () => Promise<T>) => {
        locked.push(name);
        return fn();
      },
    };
  }

  test("M3-STORAGE-006 sync restores lost and stale entries and drops the others", async () => {
    edge.entries.set("my-site", '{"id":"old","v":"dep_0","pub":true}');
    edge.entries.set("gone-site", '{"id":"s","v":null,"pub":true}');
    const registry = source({
      "my-site": {
        id: "site_1",
        visibility: "signed-in",
        liveDeployId: "dep_1",
      },
      "lost-site": { id: "site_2", visibility: "public", liveDeployId: null },
    });
    await storage.sync(registry);
    expect(entry("my-site")).toEqual({ id: "site_1", v: "dep_1", pub: false });
    expect(entry("lost-site")).toEqual({ id: "site_2", v: null, pub: true });
    expect(edge.entries.has("gone-site")).toBe(false);
    expect(edge.entries.get(SESSION_KEY)).toBe("a2V5");
    expect(registry.locked.sort()).toEqual([
      "gone-site",
      "lost-site",
      "my-site",
    ]);
  });

  test("sync reads each site as it is now, not as it was listed", async () => {
    // Claimed after the names were listed, and deleted after them.
    edge.entries.set("new-site", '{"id":"site_3","v":null,"pub":false}');
    await storage.sync(
      source(
        {
          "new-site": {
            id: "site_3",
            visibility: "private",
            liveDeployId: null,
          },
        },
        ["deleted-site"],
      ),
    );
    expect(entry("new-site")).toEqual({ id: "site_3", v: null, pub: false });
    expect(edge.entries.has("deleted-site")).toBe(false);
  });

  test("a visibility change keeps the live version; a new incarnation has none", async () => {
    await deploy("dep_1", { "index.html": "one" });
    await storage.setVisibility("my-site", "public", "site_1");
    expect(entry("my-site")).toEqual({ id: "site_1", v: "dep_1", pub: true });
    await storage.setVisibility("my-site", "private", "site_2");
    expect(entry("my-site")).toEqual({ id: "site_2", v: null, pub: false });
  });

  test("removing a site drops the entry and every object of it", async () => {
    await deploy("dep_1", { "index.html": "one" });
    bucket.objects.set("files/my-site/file_1", {
      bytes: "cat",
      contentType: "image/png",
    });
    bucket.objects.set("sites/my-site-2/dep_9/index.html", {
      bytes: "other",
      contentType: "text/html",
    });
    await storage.removeSite("my-site");
    expect(edge.entries.has("my-site")).toBe(false);
    expect([...bucket.objects.keys()]).toEqual([
      "sites/my-site-2/dep_9/index.html",
    ]);
  });

  test("a user file is committed from staging, read back and deleted", async () => {
    expect(await storage.statFile("my-site", "file_1")).toBeNull();
    bucket.objects.set("files-staging/my-site/file_1", {
      bytes: "cat",
      contentType: "image/png",
    });
    expect(await storage.statFile("my-site", "file_1")).toEqual({
      size: 3,
      hash: sha("cat"),
    });
    expect(await storage.readFile("my-site", "file_1")).toBeNull();
    await storage.commitFile("my-site", "file_1");
    await storage.commitFile("my-site", "file_1");
    expect(bucket.objects.has("files-staging/my-site/file_1")).toBe(false);
    const body = await storage.readFile("my-site", "file_1");
    expect(await new Response(body).text()).toBe("cat");
    await storage.deleteFile("my-site", "file_1");
    expect(await storage.statFile("my-site", "file_1")).toBeNull();
  });

  test("names and ids that could leave a site's prefix are refused", async () => {
    await expect(
      storage.signUpload(
        "my-site",
        "../x",
        { hash: sha("a"), size: 1 },
        { expiresAt: NOW },
      ),
    ).rejects.toThrow(/invalid deploy id/);
    await expect(storage.removeSite("a/b")).rejects.toThrow(/invalid site/);
  });
});

test("a blob the server unpacked is staged, read back and served", async () => {
  await storage.setVisibility("my-site", "private", "site_1");
  const text = "<h1>unpacked</h1>";
  await storage.stageBlob(
    "my-site",
    "dep_1",
    sha(text),
    new TextEncoder().encode(text),
  );
  expect(
    new TextDecoder().decode(
      (await storage.readStagedBlob("my-site", "dep_1", sha(text)))!,
    ),
  ).toBe(text);
  expect(
    await storage.readStagedBlob("my-site", "dep_1", sha("other")),
  ).toBeNull();
  await storage.activate("my-site", "dep_1", [
    { path: "index.html", hash: sha(text), size: text.length },
  ]);
  expect(bucket.objects.get("sites/my-site/dep_1/index.html")!.bytes).toBe(
    text,
  );
});
