import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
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
  /** Removes versions, blobs and staging that the live version does not need. */
  collectGarbage(site: string): Promise<void>;
  /** Runs scheduled garbage collection now and resolves when all background work is done. */
  idle(): Promise<void>;
  /** Resolves when the root folder is readable and writable; used by `/healthz`. */
  ping(): Promise<void>;
}

const TMP_PREFIX = ".tmp-";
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

    async acceptUpload(uploadToken, body, isDeployPending) {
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
      const { site, deployId, hash, size } = verified.claims;
      const gone = () =>
        new ApiError(
          "upload_expired",
          "The deploy is no longer pending. Create a new deploy and upload again.",
        );
      if (!(await isDeployPending(site, deployId))) {
        throw gone();
      }

      const staging = stagingDir(site, deployId);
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
      if (!failure && !(await isDeployPending(site, deployId)))
        failure = gone();
      if (failure) {
        await fs.rm(temp, { force: true });
        throw failure;
      }
      const target = path.join(staging, hash);
      if (await exists(target)) {
        await fs.rm(temp, { force: true });
      } else {
        await fs.rename(temp, target);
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
