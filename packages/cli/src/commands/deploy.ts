import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { ApiResponseError, type ApiClient } from "../api.js";
import { authenticatedClient, type GlobalOptions } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import {
  collectFiles,
  formatBytes,
  hashFile,
  type LocalFile,
} from "../files.js";
import type { CliIo } from "../io.js";
import type { Output } from "../output.js";
import { findProjectFile } from "../project.js";
import { reportVisibility, type Visibility } from "./access.js";
import { checkSiteName, type SiteJson } from "./sites.js";

/** Default server limits, checked locally to fail early (the server decides). */
const LOCAL_LIMITS = {
  maxFiles: 2000,
  maxFileBytes: 10 * 1024 * 1024,
  maxDeployBytes: 50 * 1024 * 1024,
};
const PARALLEL_UPLOADS = 8;

interface UploadJson {
  hash: string;
  size: number;
  method: string;
  url: string;
  headers: Record<string, string>;
}
interface DeployCreated {
  id: string;
  uploads: UploadJson[];
}

const changedOnDisk = (file: string | undefined) =>
  new CliError(
    "file_changed",
    `${file ?? "A file"} changed while deploying. Nothing was published; run the deploy again.`,
    EXIT.failure,
  );

/**
 * `dropsite deploy [folder] [--site NAME] [--visibility V | --public]`
 * (spec/milestone-1/cli.md, spec/milestone-2/cli.md#dropsite-deploy).
 */
export async function deploy(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  folderArg: string | undefined,
  options: { site?: string; visibility?: Visibility },
): Promise<number> {
  // 1. Folder.
  const fromCwd = await findProjectFile(io.cwd);
  let folder: string;
  if (folderArg !== undefined) folder = path.resolve(io.cwd, folderArg);
  else if (fromCwd)
    folder = path.resolve(path.dirname(fromCwd.file), fromCwd.dir ?? ".");
  else folder = io.cwd;
  const stat = await fs.stat(folder).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new CliError(
      "folder_not_found",
      `There is no folder at ${folder}.`,
      EXIT.failure,
      {
        details: { folder },
      },
    );
  }

  // 2. Site.
  const site =
    options.site ?? (await findProjectFile(folder))?.site ?? fromCwd?.site;
  if (!site) {
    throw new CliError(
      "no_site",
      "Which site? Pass --site <name>, or run `dropsite init <name>` to create dropsite.json.",
      EXIT.usage,
    );
  }
  checkSiteName(site);
  const client = await authenticatedClient(io, global);

  // 3. Collect files.
  const collected = await collectFiles(folder, (m) => out.warn(m));
  if (collected.length === 0) {
    throw new CliError(
      "nothing_to_deploy",
      `${folder} has no files to deploy.`,
      EXIT.failure,
    );
  }
  if (!collected.some((f) => f.path === "index.html")) {
    out.warn(
      "there is no index.html at the root, so the site's home page will be not found.",
    );
  }

  // 4. Local limits, before anything reaches the server.
  const tooBig = collected.find((f) => f.size > LOCAL_LIMITS.maxFileBytes);
  if (tooBig) {
    throw new CliError(
      "file_too_large",
      `${tooBig.path} is ${formatBytes(tooBig.size)}; the limit is 10 MB per file.`,
      EXIT.failure,
      {
        details: {
          path: tooBig.path,
          max: LOCAL_LIMITS.maxFileBytes,
          actual: tooBig.size,
        },
      },
    );
  }
  if (collected.length > LOCAL_LIMITS.maxFiles) {
    throw new CliError(
      "too_many_files",
      `${collected.length} files; the limit is ${LOCAL_LIMITS.maxFiles}.`,
      EXIT.failure,
      {
        details: { max: LOCAL_LIMITS.maxFiles, actual: collected.length },
      },
    );
  }
  const total = collected.reduce((sum, f) => sum + f.size, 0);
  if (total > LOCAL_LIMITS.maxDeployBytes) {
    throw new CliError(
      "site_too_large",
      `The files add up to ${formatBytes(total)}; the limit is 50 MB.`,
      EXIT.failure,
      {
        details: { max: LOCAL_LIMITS.maxDeployBytes, actual: total },
      },
    );
  }

  // 5. Claim the name if it is not the caller's yet.
  const claimed = await ensureClaimed(client, site, options.visibility);

  // 6. Hash and create the deploy.
  const files: LocalFile[] = [];
  for (const f of collected)
    files.push({ ...f, hash: await hashFile(f.absolute) });
  await testHookAfterHash(io, folder);
  const created = await client.json<DeployCreated>(`/sites/${site}/deploys`, {
    method: "POST",
    body: {
      files: files.map(({ path: p, hash, size }) => ({ path: p, hash, size })),
    },
  });

  // 7. Upload.
  const byHash = new Map(files.map((f) => [f.hash, f]));
  const uploadBytes = created.uploads.reduce((sum, u) => sum + u.size, 0);
  if (created.uploads.length > 0) {
    out.info(
      `Uploading ${created.uploads.length} of ${files.length} files (${formatBytes(uploadBytes)})`,
    );
  }
  await uploadAll(client, created.uploads, byHash);

  // 8. Finalize, with one recovery pass for blobs the server still misses.
  let finalized: { url: string };
  try {
    finalized = await client.json<{ url: string }>(
      `/sites/${site}/deploys/${created.id}/finalize`,
      { method: "POST" },
    );
  } catch (error) {
    if (
      !(error instanceof ApiResponseError) ||
      error.code !== "deploy_incomplete"
    )
      throw error;
    const missing = new Set(
      (error.details?.missing as string[] | undefined) ?? [],
    );
    const retry = created.uploads.filter((u) => missing.has(u.hash));
    if (retry.length === 0 || retry.length !== missing.size) throw error;
    await uploadAll(client, retry, byHash);
    finalized = await client.json<{ url: string }>(
      `/sites/${site}/deploys/${created.id}/finalize`,
      { method: "POST" },
    );
  }

  // 9. Result.
  out.result(finalized.url, {
    site,
    url: finalized.url,
    deployId: created.id,
    files: files.length,
    uploaded: created.uploads.length,
    bytesUploaded: uploadBytes,
  });
  reportVisibility(out, claimed, options.visibility);
  return EXIT.ok;
}

async function ensureClaimed(
  client: ApiClient,
  site: string,
  visibility: Visibility | undefined,
): Promise<SiteJson> {
  try {
    return await client.json<SiteJson>(`/sites/${site}`);
  } catch (error) {
    if (!(error instanceof ApiResponseError) || error.code !== "site_not_found")
      throw error;
  }
  return client.json<SiteJson>("/sites", {
    method: "POST",
    body:
      visibility === undefined ? { name: site } : { name: site, visibility },
  });
}

async function uploadAll(
  client: ApiClient,
  uploads: UploadJson[],
  byHash: Map<string, LocalFile>,
): Promise<void> {
  const queue = [...uploads];
  const worker = async () => {
    for (let upload = queue.shift(); upload; upload = queue.shift()) {
      const file = byHash.get(upload.hash);
      if (!file)
        throw new CliError(
          "io_error",
          `The server asked for an unknown file (${upload.hash}).`,
          EXIT.failure,
        );
      try {
        await client.send(upload.url, {
          method: upload.method,
          headers: upload.headers,
          auth: false,
          rawBody: () =>
            Readable.toWeb(
              createReadStream(file.absolute),
            ) as unknown as ReadableStream<Uint8Array>,
        });
      } catch (error) {
        // The API names a mismatch. Object storage refuses with its own
        // codes, or the request fails for a wrong length, so otherwise ask
        // the file itself (spec/milestone-3/storage.md#uploads).
        const mismatch =
          error instanceof ApiResponseError &&
          (error.code === "hash_mismatch" || error.code === "size_mismatch");
        if (mismatch || (await hasChanged(file.absolute, upload.hash)))
          throw changedOnDisk(file.path);
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_UPLOADS, uploads.length) }, worker),
  );
}

/** Whether the file no longer holds what was hashed, or cannot be read. */
async function hasChanged(absolute: string, hash: string): Promise<boolean> {
  return (await hashFile(absolute).catch(() => null)) !== hash;
}

/**
 * Test hook for M1-CLI-019: DROPSITE_TEST_CHANGE_AFTER_HASH=<path in the
 * folder> changes that file's first byte after hashing, keeping its size.
 */
async function testHookAfterHash(io: CliIo, folder: string): Promise<void> {
  const target = io.env.DROPSITE_TEST_CHANGE_AFTER_HASH;
  if (!target) return;
  const file = path.join(folder, target);
  const bytes = await fs.readFile(file);
  if (bytes.length > 0) bytes[0] = bytes[0]! ^ 0x01;
  await fs.writeFile(file, bytes);
}
