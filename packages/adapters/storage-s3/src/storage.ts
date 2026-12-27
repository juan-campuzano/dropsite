import { createHash } from "node:crypto";
import {
  DEPLOY_ID_PATTERN,
  SHA256_PATTERN,
  isValidSiteName,
  type SignedUpload,
  type SiteFile,
  type SiteId,
  type SiteLock,
  type SiteStorage,
  type Visibility,
} from "@dropsite/server";
import { servedHeaders } from "./content-types.js";
import type { EdgeStore, ObjectStore } from "./stores.js";

/** Longer paths do not fit an S3 key with the version's prefix. */
const MAX_KEY_PATH_BYTES = 900;
/** Key of the session-signing key; a site name never has a colon. */
export const SESSION_KEY = ":session";
const PARALLEL_COPIES = 16;
/** The longest life S3 allows a presigned URL. */
const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;
const FILE_ID_PATTERN = /^file_[A-Za-z0-9_-]{1,64}$/;

/** A site's value in the KeyValueStore (spec/milestone-3/edge.md#keyvaluestore). */
export interface EdgeEntry {
  id: SiteId;
  /** The live deploy, or null before the first one. */
  v: string | null;
  pub: boolean;
}

export interface EdgeSite {
  id: SiteId;
  visibility: Visibility;
  liveDeployId: string | null;
}

export interface SyncSource {
  /** Every live site's name, as the registry lists them. */
  names: string[];
  /** The site of a name now, or null. */
  getSite(name: string): Promise<EdgeSite | null>;
  /** The lock the API's instances share. */
  lock: SiteLock;
}

export interface StorageS3Options {
  objects: ObjectStore;
  edge: EdgeStore;
  /** base64url key that signs site sessions, for the edge to check them. */
  sessionKey: string;
  clock?: () => Date;
}

export interface StorageS3 extends SiteStorage {
  /**
   * Rebuilds every entry and the session key from the registry, and drops
   * entries of sites that are gone (`dropsite-server sites sync`). It may run
   * while the API serves: each site is read and written under its lock.
   */
  sync(source: SyncSource): Promise<void>;
  /** Resolves when the KeyValueStore answers. */
  ping(): Promise<void>;
}

/** The part of a file's key under its version's prefix. */
export function objectPath(path: string): string {
  return Buffer.byteLength(path) > MAX_KEY_PATH_BYTES
    ? `_ds/long/${createHash("sha256").update(path).digest("hex")}`
    : path;
}

function check(pattern: RegExp, what: string, value: string): string {
  if (!pattern.test(value))
    throw new Error(`storage-s3: invalid ${what} ${JSON.stringify(value)}`);
  return value;
}

function checkSite(site: string): string {
  if (!isValidSiteName(site))
    throw new Error(`storage-s3: invalid site name ${JSON.stringify(site)}`);
  return site;
}

const keys = {
  versions: (site: string) => `sites/${checkSite(site)}/`,
  version: (site: string, deployId: string) =>
    `${keys.versions(site)}${check(DEPLOY_ID_PATTERN, "deploy id", deployId)}/`,
  manifests: (site: string) => `manifests/${checkSite(site)}/`,
  manifest: (site: string, deployId: string) =>
    `${keys.manifests(site)}${check(DEPLOY_ID_PATTERN, "deploy id", deployId)}.json`,
  staging: (site: string, deployId: string) =>
    `staging/${checkSite(site)}/${check(DEPLOY_ID_PATTERN, "deploy id", deployId)}/`,
  file: (site: string, fileId: string) =>
    `files/${checkSite(site)}/${check(FILE_ID_PATTERN, "file id", fileId)}`,
  stagedFile: (site: string, fileId: string) =>
    `files-staging/${checkSite(site)}/${check(FILE_ID_PATTERN, "file id", fileId)}`,
};

async function inParallel<T>(
  items: T[],
  run: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift())
      await run(item);
  };
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_COPIES, items.length) }, worker),
  );
}

/**
 * `SiteStorage` on one private S3 bucket, with the CloudFront KeyValueStore
 * saying which version of each site is live (spec/milestone-3/storage.md).
 * The caller serializes changes to one site with a `SiteLock`.
 */
export function createStorageS3Adapter(options: StorageS3Options): StorageS3 {
  const { objects, edge, sessionKey } = options;
  const clock = options.clock ?? (() => new Date());

  async function entry(site: string): Promise<EdgeEntry | null> {
    const value = await edge.get(checkSite(site));
    return value === null ? null : (JSON.parse(value) as EdgeEntry);
  }

  const writeEntry = (site: string, value: EdgeEntry) =>
    edge.put(checkSite(site), JSON.stringify(value));

  async function manifest(site: string, deployId: string) {
    const body = await objects.get(keys.manifest(site, deployId));
    if (!body)
      throw new Error(
        `storage-s3: the manifest of ${site} ${deployId} is missing`,
      );
    return (await new Response(body).json()) as SiteFile[];
  }

  async function deletePrefix(prefix: string): Promise<void> {
    const found = await objects.list(prefix);
    if (found.length > 0) await objects.delete(found.map((o) => o.key));
  }

  async function presign(
    key: string,
    content: { contentType: string; size: number; hash: string },
    expiresAt: Date,
  ): Promise<SignedUpload> {
    check(SHA256_PATTERN, "hash", content.hash);
    const seconds = Math.floor(
      (expiresAt.getTime() - clock().getTime()) / 1000,
    );
    const { url, headers } = await objects.presignPut(key, {
      contentType: content.contentType,
      size: content.size,
      sha256: content.hash,
      expiresInSeconds: Math.min(Math.max(seconds, 1), MAX_PRESIGN_SECONDS),
    });
    return {
      url,
      method: "PUT",
      headers,
      expiresAt: expiresAt.toISOString(),
    };
  }

  /** Removes the versions that are neither live nor the one before. */
  async function deleteOldVersions(site: string, keep: string[]) {
    const kept = [
      ...keep.map((id) => keys.version(site, id)),
      ...keep.map((id) => keys.manifest(site, id)),
    ];
    const found = [
      ...(await objects.list(keys.versions(site))),
      ...(await objects.list(keys.manifests(site))),
    ];
    const old = found
      .map((o) => o.key)
      .filter((key) => !kept.some((prefix) => key.startsWith(prefix)));
    if (old.length > 0) await objects.delete(old);
  }

  return {
    async ping() {
      await edge.get(SESSION_KEY);
    },

    async listLiveFiles(site) {
      const live = (await entry(site))?.v;
      return live ? manifest(site, live) : [];
    },

    async signUpload(site, deployId, blob, { expiresAt }) {
      const key =
        keys.staging(site, deployId) + check(SHA256_PATTERN, "hash", blob.hash);
      return presign(
        key,
        { contentType: "application/octet-stream", ...blob },
        expiresAt,
      );
    },

    async listStagedBlobs(site, deployId) {
      const prefix = keys.staging(site, deployId);
      return (await objects.list(prefix))
        .map((o) => ({ hash: o.key.slice(prefix.length), size: o.size }))
        .filter((blob) => SHA256_PATTERN.test(blob.hash));
    },

    async readStagedBlob(site, deployId, hash) {
      const body = await objects.get(
        keys.staging(site, deployId) + check(SHA256_PATTERN, "hash", hash),
      );
      return body
        ? new Uint8Array(await new Response(body).arrayBuffer())
        : null;
    },

    async stageBlob(site, deployId, hash, content) {
      await objects.put(
        keys.staging(site, deployId) + check(SHA256_PATTERN, "hash", hash),
        content,
        "application/octet-stream",
      );
    },

    async activate(site, deployId, files) {
      const current = await entry(site);
      if (!current)
        throw new Error(
          `storage-s3: ${site} has no edge entry; run "sites sync"`,
        );
      // Already switched: a repeat after a timeout or crash.
      if (current.v === deployId) return;

      const staging = keys.staging(site, deployId);
      const staged = new Set((await objects.list(staging)).map((o) => o.key));
      const live = new Map<string, string>();
      if (current.v)
        for (const file of await manifest(site, current.v))
          live.set(
            file.hash,
            keys.version(site, current.v) + objectPath(file.path),
          );

      // Everything is checked before the first copy.
      const copies = files.map((file) => {
        const upload = staging + check(SHA256_PATTERN, "hash", file.hash);
        const from = staged.has(upload) ? upload : live.get(file.hash);
        if (!from)
          throw new Error(
            `storage-s3: blob ${file.hash} is neither staged nor live`,
          );
        return {
          from,
          to: keys.version(site, deployId) + objectPath(file.path),
          headers: servedHeaders(file.path),
        };
      });
      await inParallel(copies, (c) => objects.copy(c.from, c.to, c.headers));
      await objects.put(
        keys.manifest(site, deployId),
        JSON.stringify(files),
        "application/json",
      );
      // The switch: one write. The previous version stays for requests in
      // flight and for edges that have not caught up.
      await writeEntry(site, { ...current, v: deployId });
      // A failure here leaves files for the next deploy to remove.
      await deleteOldVersions(
        site,
        current.v ? [deployId, current.v] : [deployId],
      ).catch(() => {});
    },

    discardStaging: async (site, deployId) =>
      deletePrefix(keys.staging(site, deployId)),

    async removeSite(site) {
      // The entry first: from here on the edge serves nothing of the site.
      await edge.delete(checkSite(site));
      for (const prefix of [
        "sites",
        "manifests",
        "staging",
        "files",
        "files-staging",
      ])
        await deletePrefix(`${prefix}/${site}/`);
    },

    async setVisibility(site, visibility, siteId) {
      const current = await entry(site);
      await writeEntry(site, {
        id: siteId,
        v: current?.id === siteId ? current.v : null,
        pub: visibility === "public",
      });
    },

    async signFileUpload(site, _siteId, fileId, blob, { expiresAt }) {
      return presign(keys.stagedFile(site, fileId), blob, expiresAt);
    },

    async statFile(site, fileId) {
      const found =
        (await objects.head(keys.file(site, fileId))) ??
        (await objects.head(keys.stagedFile(site, fileId)));
      return found?.sha256 ? { size: found.size, hash: found.sha256 } : null;
    },

    async commitFile(site, fileId) {
      const staged = keys.stagedFile(site, fileId);
      const final = keys.file(site, fileId);
      if (await objects.head(staged)) {
        // The API serves user files and sets their headers itself.
        await objects.copy(staged, final, {
          contentType: "application/octet-stream",
          cacheControl: "no-store",
        });
        await objects.delete([staged]);
      } else if (!(await objects.head(final))) {
        throw new Error(`storage-s3: ${fileId} was not uploaded`);
      }
    },

    readFile: async (site, fileId) => objects.get(keys.file(site, fileId)),

    deleteFile: async (site, fileId) =>
      objects.delete([keys.file(site, fileId), keys.stagedFile(site, fileId)]),

    async sync({ names, getSite, lock }) {
      await edge.put(SESSION_KEY, sessionKey);
      const all = new Set([...names, ...(await edge.keys())]);
      all.delete(SESSION_KEY);
      for (const name of all)
        await lock(name, async () => {
          const site = await getSite(name);
          if (!site) return edge.delete(name);
          await writeEntry(name, {
            id: site.id,
            v: site.liveDeployId,
            pub: site.visibility === "public",
          });
        });
    },
  };
}
