import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import {
  ApiError,
  DEPLOY_ID_PATTERN,
  SHA256_PATTERN,
  checkPath,
  isValidSiteName,
  type BlobRef,
  type SignedUpload,
  type SiteFile,
  type SiteStorage,
  type UploadTarget,
} from "@dropsite/server";
import { createUploadToken, verifyUploadToken } from "./upload-token.js";

export interface StorageFsOptions {
  /** Folder holding one folder per site, for example `/srv/sites`. */
  root: string;
  /** Secret that signs upload tokens (DROPSITE_UPLOAD_SECRET). */
  uploadSecret: string;
  /** API base URL ending in `/v1`; upload URLs point at `<base>/uploads/<token>`. */
  apiBaseUrl: string;
  clock?: () => Date;
  /**
   * How long an old version stays on disk after the switch, so requests that
   * already resolved `current` can finish reading it. Default 10 seconds.
   */
  gcDelayMs?: number;
  /** Staging folders older than this are removed during garbage collection. Default 2 hours. */
  staleStagingMs?: number;
}

export interface StorageFs extends SiteStorage {
  acceptUpload: NonNullable<SiteStorage["acceptUpload"]>;
  uploadTarget: NonNullable<SiteStorage["uploadTarget"]>;
  /** Removes versions, blobs and staging that the live version does not need. */
  collectGarbage(site: string): Promise<void>;
  /** Runs scheduled garbage collection now and resolves when all background work is done. */
  idle(): Promise<void>;
  /** Resolves when the root folder is readable and writable; used by `/healthz`. */
  ping(): Promise<void>;
}

const TMP_PREFIX = ".tmp-";
/** Server-made file ids: `file_` and base64url characters. */
const FILE_ID_PATTERN = /^file_[A-Za-z0-9_-]{1,64}$/;
const tmpName = () => `${TMP_PREFIX}${randomBytes(8).toString("hex")}`;

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * `SiteStorage` on the local file system (spec/milestone-1/docker.md):
 *
 * ```
 * <root>/<site>/current -> versions/<deployId>   swapped with one rename
 * <root>/<site>/versions/<deployId>/<path...>     hard links into blobs/
 * <root>/<site>/manifests/<deployId>.json         the version's file list
 * <root>/<site>/staging/<deployId>/<hash>         uploads of a pending deploy
 * <root>/<site>/blobs/<hash>                      content-addressed store
 * <root>/<site>/public                            empty marker, only while the site is public
 * <root>/<site>/files/<fileId>                     user files, outside versions/
 * <root>/<site>/files-staging/<fileId>             uploads of pending user files
 * <root>/.trash/                                  deleted sites, removed in the background
 * ```
 */
export function createStorageFsAdapter(options: StorageFsOptions): StorageFs {
  const root = path.resolve(options.root);
  const clock = options.clock ?? (() => new Date());
  const gcDelayMs = options.gcDelayMs ?? 10_000;
  const staleStagingMs = options.staleStagingMs ?? 2 * 60 * 60 * 1000;
  const uploadBase = options.apiBaseUrl.replace(/\/+$/, "");
  const pending = new Set<Promise<void>>();

  const locks = new Map<string, Promise<unknown>>();
  /** Runs `fn` after every earlier locked operation on the same site has finished. */
  function withSiteLock<T>(site: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(site) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const settled = run.catch(() => {});
    locks.set(site, settled);
    void settled.then(() => {
      if (locks.get(site) === settled) locks.delete(site);
    });
    return run;
  }

  const track = (work: Promise<void>) => {
    const tracked = work.catch(() => {}).finally(() => pending.delete(tracked));
    pending.add(tracked);
  };

  const siteDir = (site: string) => {
    if (!isValidSiteName(site))
      throw new Error(`storage-fs: invalid site name ${JSON.stringify(site)}`);
    return path.join(root, site);
  };
  const checkDeployId = (deployId: string) => {
    if (!DEPLOY_ID_PATTERN.test(deployId))
      throw new Error(
        `storage-fs: invalid deploy id ${JSON.stringify(deployId)}`,
      );
    return deployId;
  };
  const checkFileId = (fileId: string) => {
    if (!FILE_ID_PATTERN.test(fileId))
      throw new Error(`storage-fs: invalid file id ${JSON.stringify(fileId)}`);
    return fileId;
  };
  const checkHash = (hash: string) => {
    if (!SHA256_PATTERN.test(hash))
      throw new Error(`storage-fs: invalid hash ${JSON.stringify(hash)}`);
    return hash;
  };
  const stagingDir = (site: string, deployId: string) =>
    path.join(siteDir(site), "staging", checkDeployId(deployId));

  /** Resolves `file` inside `base`, refusing anything that would land outside it. */
  const inside = (base: string, file: string) => {
    const problem = checkPath(file, {
      maxPathBytes: 1024,
      maxPathSegmentBytes: 255,
    });
    const target = path.resolve(base, file);
    if (problem !== null || !target.startsWith(base + path.sep)) {
      throw new Error(
        `storage-fs: refusing path ${JSON.stringify(file)}${problem ? ` (${problem})` : ""}`,
      );
    }
    return target;
  };

  async function liveDeployId(site: string): Promise<string | null> {
    try {
      const target = await fs.readlink(path.join(siteDir(site), "current"));
      return path.basename(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return null;
      throw error;
    }
  }

  async function readManifest(
    site: string,
    deployId: string,
  ): Promise<SiteFile[]> {
    const raw = await fs.readFile(
      path.join(siteDir(site), "manifests", `${checkDeployId(deployId)}.json`),
      "utf8",
    );
    return JSON.parse(raw) as SiteFile[];
  }

  async function collectGarbageUnlocked(site: string): Promise<void> {
    const dir = siteDir(site);
    if (!(await exists(dir))) return;
    const live = await liveDeployId(site);
    const keepBlobs = new Set<string>();
    if (live)
      for (const f of await readManifest(site, live)) keepBlobs.add(f.hash);

    const list = async (sub: string) => {
      try {
        return await fs.readdir(path.join(dir, sub));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    };
    for (const name of await list("versions")) {
      if (name === live || name.startsWith(TMP_PREFIX)) continue;
      await fs.rm(path.join(dir, "versions", name), {
        recursive: true,
        force: true,
      });
    }
    for (const name of await list("manifests")) {
      if (name === `${live}.json` || name.startsWith(TMP_PREFIX)) continue;
      await fs.rm(path.join(dir, "manifests", name), { force: true });
    }
    for (const name of await list("blobs")) {
      if (keepBlobs.has(name) || name.startsWith(TMP_PREFIX)) continue;
      await fs.rm(path.join(dir, "blobs", name), { force: true });
    }
    // mtimes are real file system times, so compare with the real clock.
    const cutoff = Date.now() - staleStagingMs;
    for (const name of await list("staging")) {
      const stat = await fs
        .stat(path.join(dir, "staging", name))
        .catch(() => null);
      if (stat && stat.mtimeMs < cutoff)
        await fs.rm(path.join(dir, "staging", name), {
          recursive: true,
          force: true,
        });
    }
  }

  const scheduled = new Map<NodeJS.Timeout, () => void>();
  function scheduleGarbageCollection(site: string): void {
    const run = () => {
      scheduled.delete(timer);
      track(collectGarbage(site));
    };
    const timer = setTimeout(run, gcDelayMs);
    timer.unref();
    scheduled.set(timer, run);
  }

  const collectGarbage = (site: string) =>
    withSiteLock(site, () => collectGarbageUnlocked(site));

  return {
    async ping() {
      await fs.mkdir(root, { recursive: true });
      await fs.access(root, fsConstants.R_OK | fsConstants.W_OK);
    },

    async listLiveFiles(site) {
      const live = await liveDeployId(site);
      return live ? readManifest(site, live) : [];
    },

    async signUpload(
      site,
      deployId,
      blob,
      { expiresAt },
    ): Promise<SignedUpload> {
      siteDir(site);
      checkDeployId(deployId);
      checkHash(blob.hash);
      const token = createUploadToken(
        {
          kind: "deploy",
          site,
          deployId,
          hash: blob.hash,
          size: blob.size,
          exp: Math.floor(expiresAt.getTime() / 1000),
        },
        options.uploadSecret,
      );
      return {
        url: `${uploadBase}/uploads/${token}`,
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        expiresAt: expiresAt.toISOString(),
      };
    },

    uploadTarget(uploadToken) {
      const verified = verifyUploadToken(
        uploadToken,
        options.uploadSecret,
        clock(),
      );
      if (!verified.ok) return null;
      const c = verified.claims;
      return c.kind === "file"
        ? { kind: "file", site: c.site, siteId: c.siteId, fileId: c.fileId }
        : { kind: "deploy", site: c.site, deployId: c.deployId };
    },

    async signFileUpload(site, siteId, fileId, blob, { expiresAt }) {
      siteDir(site);
      checkFileId(fileId);
      checkHash(blob.hash);
      const token = createUploadToken(
        {
          kind: "file",
          site,
          siteId,
          fileId,
          contentType: blob.contentType,
          hash: blob.hash,
          size: blob.size,
          exp: Math.floor(expiresAt.getTime() / 1000),
        },
        options.uploadSecret,
      );
      return {
        url: `${uploadBase}/uploads/${token}`,
        method: "PUT",
        headers: { "content-type": blob.contentType },
        expiresAt: expiresAt.toISOString(),
      };
    },

    async statFile(site, fileId) {
      for (const dir of ["files", "files-staging"]) {
        const file = path.join(siteDir(site), dir, checkFileId(fileId));
        try {
          const content = await fs.readFile(file);
          return {
            size: content.byteLength,
            hash: createHash("sha256").update(content).digest("hex"),
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return null;
    },

    async commitFile(site, fileId) {
      const dir = siteDir(site);
      const staged = path.join(dir, "files-staging", checkFileId(fileId));
      const final = path.join(dir, "files", fileId);
      await fs.mkdir(path.join(dir, "files"), { recursive: true });
      try {
        await fs.rename(staged, final);
      } catch (error) {
        // Already committed (a repeated complete) is fine.
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          !(await exists(final))
        )
          throw error;
      }
    },

    async readFile(site, fileId) {
      const file = path.join(siteDir(site), "files", checkFileId(fileId));
      if (!(await exists(file))) return null;
      return Readable.toWeb(
        createReadStream(file),
      ) as unknown as ReadableStream<Uint8Array>;
    },

    async deleteFile(site, fileId) {
      const dir = siteDir(site);
      checkFileId(fileId);
      await fs.rm(path.join(dir, "files", fileId), { force: true });
      await fs.rm(path.join(dir, "files-staging", fileId), { force: true });
    },

    async acceptUpload(uploadToken, body, isPending) {
      const verified = verifyUploadToken(
        uploadToken,
        options.uploadSecret,
        clock(),
      );
      if (!verified.ok) {
        throw new ApiError(
          "invalid_upload_token",
          "The upload URL is not valid or has expired.",
        );
      }
      const claims = verified.claims;
      const { site, hash, size } = claims;
      const target: UploadTarget =
        claims.kind === "file"
          ? {
              kind: "file",
              site,
              siteId: claims.siteId,
              fileId: claims.fileId,
            }
          : { kind: "deploy", site, deployId: claims.deployId };
      const gone = () =>
        new ApiError(
          "upload_expired",
          target.kind === "file"
            ? "The file is no longer pending. Create it again and upload again."
            : "The deploy is no longer pending. Create a new deploy and upload again.",
        );
      if (!(await isPending(target))) {
        throw gone();
      }

      const staging =
        target.kind === "file"
          ? path.join(siteDir(site), "files-staging")
          : stagingDir(site, target.deployId);
      await fs.mkdir(staging, { recursive: true });
      const temp = path.join(staging, tmpName());
      const handle = await fs.open(temp, "wx", 0o644);
      const digest = createHash("sha256");
      let received = 0;
      let failure: ApiError | null = null;
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > size) {
            failure = new ApiError(
              "size_mismatch",
              `The upload is longer than the expected ${size} bytes.`,
              {
                details: { expected: size },
              },
            );
            reader.releaseLock();
            break;
          }
          digest.update(value);
          await handle.write(value);
        }
      } finally {
        await handle.close();
      }
      if (!failure && received !== size) {
        failure = new ApiError(
          "size_mismatch",
          `The upload is ${received} bytes; expected ${size}.`,
          {
            details: { expected: size, actual: received },
          },
        );
      }
      if (!failure && digest.digest("hex") !== hash) {
        failure = new ApiError(
          "hash_mismatch",
          "The upload's SHA-256 differs from the expected hash.",
          {
            details: { expected: hash },
          },
        );
      }
      if (!failure && !(await isPending(target))) failure = gone();
      if (failure) {
        await fs.rm(temp, { force: true });
        throw failure;
      }
      const name = target.kind === "file" ? checkFileId(target.fileId) : hash;
      const destination = path.join(staging, name);
      if (await exists(destination)) {
        await fs.rm(temp, { force: true });
      } else {
        await fs.rename(temp, destination);
      }
    },

    async listStagedBlobs(site, deployId): Promise<BlobRef[]> {
      const staging = stagingDir(site, deployId);
      let names: string[];
      try {
        names = await fs.readdir(staging);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const blobs: BlobRef[] = [];
      for (const name of names) {
        if (!SHA256_PATTERN.test(name)) continue;
        const stat = await fs.stat(path.join(staging, name));
        blobs.push({ hash: name, size: stat.size });
      }
      return blobs;
    },

    async readStagedBlob(site, deployId, hash) {
      try {
        return await fs.readFile(
          path.join(stagingDir(site, deployId), checkHash(hash)),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },

    async stageBlob(site, deployId, hash, content) {
      const staging = stagingDir(site, deployId);
      await fs.mkdir(staging, { recursive: true });
      const temp = path.join(staging, tmpName());
      await fs.writeFile(temp, content, { mode: 0o644 });
      // One rename: a blob is never seen half written.
      await fs.rename(temp, path.join(staging, checkHash(hash)));
    },

    activate: (site, deployId, files) =>
      withSiteLock(site, () => activateUnlocked(site, deployId, files)),

    async discardStaging(site, deployId) {
      await fs.rm(stagingDir(site, deployId), { recursive: true, force: true });
    },

    removeSite: (site) =>
      withSiteLock(site, async () => {
        const dir = siteDir(site);
        if (!(await exists(dir))) return;
        const trash = path.join(root, ".trash");
        await fs.mkdir(trash, { recursive: true });
        const doomed = path.join(
          trash,
          `${site}-${randomBytes(6).toString("hex")}`,
        );
        // One rename makes the whole site disappear for the edge at once.
        await fs.rename(dir, doomed);
        track(fs.rm(doomed, { recursive: true, force: true }));
      }),

    setVisibility: (site, visibility) =>
      withSiteLock(site, async () => {
        const dir = siteDir(site);
        const marker = path.join(dir, "public");
        if (visibility !== "public") {
          // One unlink: the edge stops serving the site without a check.
          await fs.rm(marker, { force: true });
          return;
        }
        if (await exists(marker)) return;
        await fs.mkdir(dir, { recursive: true });
        const temp = path.join(dir, `.public-${tmpName()}`);
        await fs.writeFile(temp, "");
        // One rename: the marker appears complete or not at all.
        await fs.rename(temp, marker);
      }),

    collectGarbage,

    async idle() {
      // Scheduled collections run now instead of waiting for their delay.
      for (const [timer, run] of [...scheduled]) {
        clearTimeout(timer);
        run();
      }
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };

  async function activateUnlocked(
    site: string,
    deployId: string,
    files: SiteFile[],
  ): Promise<void> {
    const dir = siteDir(site);
    checkDeployId(deployId);
    const versionsDir = path.join(dir, "versions");
    const blobsDir = path.join(dir, "blobs");
    const manifestsDir = path.join(dir, "manifests");
    const staging = stagingDir(site, deployId);
    await fs.mkdir(versionsDir, { recursive: true });
    await fs.mkdir(blobsDir, { recursive: true });
    await fs.mkdir(manifestsDir, { recursive: true });

    // Refuse the whole version before writing anything if any path escapes.
    const build = path.join(versionsDir, tmpName());
    const targets = files.map((f) => {
      checkHash(f.hash);
      return inside(build, f.path);
    });

    const version = path.join(versionsDir, deployId);
    if (!(await exists(version))) {
      for (const hash of new Set(files.map((f) => f.hash))) {
        const blob = path.join(blobsDir, hash);
        if (await exists(blob)) continue;
        const staged = path.join(staging, hash);
        if (!(await exists(staged)))
          throw new Error(
            `storage-fs: blob ${hash} is neither staged nor live`,
          );
        await fs.link(staged, blob).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      }
      await fs.mkdir(build, { recursive: true });
      try {
        for (const [i, file] of files.entries()) {
          await fs.mkdir(path.dirname(targets[i]!), { recursive: true });
          await fs.link(path.join(blobsDir, file.hash), targets[i]!);
        }
        const manifestTemp = path.join(manifestsDir, tmpName());
        await fs.writeFile(manifestTemp, JSON.stringify(files));
        await fs.rename(
          manifestTemp,
          path.join(manifestsDir, `${deployId}.json`),
        );
        await fs.rename(build, version);
      } catch (error) {
        await fs.rm(build, { recursive: true, force: true });
        // A concurrent activation of the same deploy may have finished first.
        if (!(await exists(version))) throw error;
      }
    }

    // The atomic switch: a new symlink renamed over `current`.
    const link = path.join(dir, tmpName());
    await fs.symlink(path.join("versions", deployId), link);
    await fs.rename(link, path.join(dir, "current"));

    await fs.rm(staging, { recursive: true, force: true });
    if (gcDelayMs <= 0) await collectGarbageUnlocked(site);
    else scheduleGarbageCollection(site);
  }
}
