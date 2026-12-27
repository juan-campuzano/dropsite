import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../errors.js";
import type { BlobRef, SiteFile, SiteStorage, UploadTarget } from "../ports.js";

interface SiteState {
  live: { deployId: string; files: SiteFile[] } | null;
  blobs: Map<string, Uint8Array>;
  staging: Map<string, Map<string, Uint8Array>>;
  /** User files by id: staged until committed. */
  files: Map<string, { bytes: Uint8Array; committed: boolean }>;
}

export interface MemoryStorage extends SiteStorage {
  acceptUpload: NonNullable<SiteStorage["acceptUpload"]>;
  uploadTarget: NonNullable<SiteStorage["uploadTarget"]>;
  /** The bytes served at `path` of the site's live version, or undefined. */
  servedFile(site: string, path: string): Uint8Array | undefined;
  liveDeployId(site: string): string | null;
  /** Whether the edge would serve the site as public (the storage-fs marker). */
  isPublic(site: string): boolean;
}

/**
 * In-memory `SiteStorage` for API tests. Upload URLs point at
 * `<apiBaseUrl>/uploads/<random token>`; the token is looked up, not signed.
 */
export function createMemoryStorage(options: {
  apiBaseUrl: string;
  clock?: () => Date;
}): MemoryStorage {
  const clock = options.clock ?? (() => new Date());
  const sites = new Map<string, SiteState>();
  const publicSites = new Set<string>();
  const tokens = new Map<
    string,
    {
      target: UploadTarget;
      hash: string;
      size: number;
      expiresAt: Date;
    }
  >();
  const state = (site: string) => {
    let s = sites.get(site);
    if (!s)
      sites.set(
        site,
        (s = {
          live: null,
          blobs: new Map(),
          staging: new Map(),
          files: new Map(),
        }),
      );
    return s;
  };

  return {
    async listLiveFiles(site) {
      return structuredClone(sites.get(site)?.live?.files ?? []);
    },

    async signUpload(site, deployId, blob, { expiresAt }) {
      const token = randomBytes(24).toString("base64url");
      tokens.set(token, {
        target: { kind: "deploy", site, deployId },
        hash: blob.hash,
        size: blob.size,
        expiresAt,
      });
      return {
        url: `${options.apiBaseUrl}/uploads/${token}`,
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        expiresAt: expiresAt.toISOString(),
      };
    },

    uploadTarget(uploadToken) {
      const claims = tokens.get(uploadToken);
      if (!claims || clock().getTime() >= claims.expiresAt.getTime())
        return null;
      return structuredClone(claims.target);
    },

    async signFileUpload(site, siteId, fileId, blob, { expiresAt }) {
      const token = randomBytes(24).toString("base64url");
      tokens.set(token, {
        target: { kind: "file", site, siteId, fileId },
        hash: blob.hash,
        size: blob.size,
        expiresAt,
      });
      return {
        url: `${options.apiBaseUrl}/uploads/${token}`,
        method: "PUT",
        headers: { "content-type": blob.contentType },
        expiresAt: expiresAt.toISOString(),
      };
    },

    async statFile(site, fileId) {
      const file = sites.get(site)?.files.get(fileId);
      return file
        ? {
            size: file.bytes.byteLength,
            hash: createHash("sha256").update(file.bytes).digest("hex"),
          }
        : null;
    },

    async commitFile(site, fileId) {
      const file = sites.get(site)?.files.get(fileId);
      if (file) file.committed = true;
    },

    async readFile(site, fileId) {
      const file = sites.get(site)?.files.get(fileId);
      if (!file?.committed) return null;
      return new Response(new Uint8Array(file.bytes)).body!;
    },

    async deleteFile(site, fileId) {
      sites.get(site)?.files.delete(fileId);
    },

    async acceptUpload(uploadToken, body, isPending) {
      const claims = tokens.get(uploadToken);
      if (!claims || clock().getTime() >= claims.expiresAt.getTime()) {
        throw new ApiError(
          "invalid_upload_token",
          "The upload URL is not valid or has expired.",
        );
      }
      if (!(await isPending(claims.target))) {
        throw new ApiError(
          "upload_expired",
          "The deploy or file is no longer pending.",
        );
      }
      const chunks: Uint8Array[] = [];
      let length = 0;
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > claims.size) {
          reader.releaseLock();
          throw new ApiError(
            "size_mismatch",
            "The upload is longer than expected.",
          );
        }
        chunks.push(value);
      }
      if (length !== claims.size)
        throw new ApiError("size_mismatch", "The upload has the wrong length.");
      const bytes = Buffer.concat(chunks);
      if (createHash("sha256").update(bytes).digest("hex") !== claims.hash) {
        throw new ApiError(
          "hash_mismatch",
          "The upload has the wrong SHA-256.",
        );
      }
      const target = claims.target;
      const s = state(target.site);
      if (target.kind === "file") {
        if (!s.files.has(target.fileId))
          s.files.set(target.fileId, {
            bytes: new Uint8Array(bytes),
            committed: false,
          });
        return;
      }
      let staged = s.staging.get(target.deployId);
      if (!staged) s.staging.set(target.deployId, (staged = new Map()));
      if (!staged.has(claims.hash))
        staged.set(claims.hash, new Uint8Array(bytes));
    },

    async listStagedBlobs(site, deployId): Promise<BlobRef[]> {
      const staged = sites.get(site)?.staging.get(deployId);
      return staged
        ? [...staged].map(([hash, bytes]) => ({ hash, size: bytes.byteLength }))
        : [];
    },

    async readStagedBlob(site, deployId, hash) {
      return sites.get(site)?.staging.get(deployId)?.get(hash) ?? null;
    },

    async stageBlob(site, deployId, hash, content) {
      const s = state(site);
      let staged = s.staging.get(deployId);
      if (!staged) s.staging.set(deployId, (staged = new Map()));
      staged.set(hash, new Uint8Array(content));
    },

    async activate(site, deployId, files) {
      const s = state(site);
      const staged = s.staging.get(deployId) ?? new Map<string, Uint8Array>();
      for (const f of files) {
        const bytes = staged.get(f.hash) ?? s.blobs.get(f.hash);
        if (!bytes)
          throw new Error(
            `memory storage: blob ${f.hash} is neither staged nor live`,
          );
        s.blobs.set(f.hash, bytes);
      }
      s.live = { deployId, files: structuredClone(files) };
      s.staging.delete(deployId);
      const keep = new Set(files.map((f) => f.hash));
      for (const hash of [...s.blobs.keys()])
        if (!keep.has(hash)) s.blobs.delete(hash);
    },

    async discardStaging(site, deployId) {
      sites.get(site)?.staging.delete(deployId);
    },

    async removeSite(site) {
      sites.delete(site);
      publicSites.delete(site);
    },

    async setVisibility(site, visibility) {
      if (visibility === "public") publicSites.add(site);
      else publicSites.delete(site);
    },

    isPublic(site) {
      return publicSites.has(site);
    },

    servedFile(site, path) {
      const s = sites.get(site);
      const file = s?.live?.files.find((f) => f.path === path);
      return file ? s!.blobs.get(file.hash) : undefined;
    },

    liveDeployId(site) {
      return sites.get(site)?.live?.deployId ?? null;
    },
  };
}
