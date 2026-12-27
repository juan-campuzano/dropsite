/**
 * Reads the zip of an archive deploy (spec/milestone-4/app.md#zip-deploys):
 * checks every entry, keeps the ones the CLI would deploy, and counts the
 * unpacked bytes itself, whatever the archive's headers claim.
 */
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";
import { ApiError } from "./errors.js";
import type { Limits } from "./limits.js";
import { checkPath } from "./paths.js";
import type { SiteFile } from "./ports.js";

/** Names never deployed, wherever they are. Keep in step with the CLI. */
const SKIPPED_NAMES = new Set([
  ".git",
  "node_modules",
  "dropsite.json",
  ".DS_Store",
  "Thumbs.db",
  "__MACOSX",
]);
/** Not deployed from the root of the site. */
const ROOT_SKIPPED_NAMES = new Set(["AGENTS.md", "CLAUDE.md"]);

/** Entries an archive may list, ignored ones included, per file it may hold. */
const ENTRIES_PER_FILE = 50;
/** Files handed to the store at once. */
const PARALLEL_STORES = 16;

const TYPE_MASK = 0o170000;
const REGULAR = 0o100000;
const DIRECTORY = 0o040000;

function invalidArchive(reason: string, message: string): ApiError {
  return new ApiError("invalid_archive", message, { details: { reason } });
}

function invalidPath(path: string, reason: string): ApiError {
  return new ApiError(
    "invalid_path",
    `The path ${JSON.stringify(path)} is not allowed (${reason}).`,
    { details: { path, reason } },
  );
}

function open(zip: Buffer): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    fromBuffer(
      zip,
      // Names are checked here, and sizes are counted here.
      { lazyEntries: true, decodeStrings: false, validateEntrySizes: false },
      (error, file) => (error ? reject(error) : resolve(file)),
    );
  });
}

function entries(file: ZipFile, limits: Limits): Promise<Entry[]> {
  // Checked before any is read: a huge list would fill the memory.
  const max = limits.maxFilesPerDeploy * ENTRIES_PER_FILE;
  if (file.entryCount > max)
    throw invalidArchive(
      "too_many_entries",
      `The archive lists ${file.entryCount} entries; the limit is ${max}.`,
    );
  return new Promise((resolve, reject) => {
    const found: Entry[] = [];
    file.on("error", reject);
    file.on("end", () => resolve(found));
    file.on("entry", (entry: Entry) => {
      found.push(entry);
      file.readEntry();
    });
    file.readEntry();
  });
}

function nameOf(entry: Entry): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      entry.fileName as unknown as Buffer,
    );
  } catch {
    throw invalidPath("(not UTF-8)", "invalid_utf8");
  }
}

/** Whether the CLI would leave this path out, root-only rules apart. */
function ignored(segments: string[]): boolean {
  return segments.some(
    (segment) =>
      SKIPPED_NAMES.has(segment) ||
      (segment.startsWith(".") && segment !== ".well-known"),
  );
}

/** Left out because of where it is, once the path is the one to deploy. */
function ignoredAt(path: string): boolean {
  const segments = path.split("/");
  return (
    ROOT_SKIPPED_NAMES.has(path) ||
    segments.indexOf(".well-known", 1) > 0 ||
    // A file of that name is a dot file; a folder at the root is served.
    path === ".well-known"
  );
}

interface Kept {
  path: string;
  entry: Entry;
}

/** The entries to deploy, with the paths they are served at. */
function select(all: Entry[], limits: Limits): Kept[] {
  let kept: Kept[] = [];
  for (const entry of all) {
    const name = nameOf(entry);
    const directory = name.endsWith("/");
    const path = directory ? name.slice(0, -1) : name;
    const problem = checkPath(path, limits);
    if (problem !== null) throw invalidPath(name.slice(0, 1024), problem);
    // What is left out anyway may be anything, such as the links that
    // package managers make in node_modules/.
    if (ignored(path.split("/")) || ROOT_SKIPPED_NAMES.has(path)) continue;
    const type = (entry.externalFileAttributes >>> 16) & TYPE_MASK;
    if (type !== 0 && type !== REGULAR && type !== DIRECTORY)
      throw invalidArchive(
        "special_file",
        `${path} is a symbolic link or another special file.`,
      );
    if (directory || type === DIRECTORY) continue;
    // Bit 0 is encryption, bit 6 strong encryption.
    if (entry.generalPurposeBitFlag & 0x41)
      throw invalidArchive("encrypted", `${path} is encrypted.`);
    if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)
      throw invalidArchive(
        "unsupported_compression",
        `${path} is compressed with a method other than deflate.`,
      );
    kept.push({ path, entry });
  }

  // A zipped folder deploys its contents.
  const top = kept[0]?.path.split("/")[0];
  if (
    top !== undefined &&
    top !== ".well-known" &&
    kept.every((file) => file.path.startsWith(`${top}/`))
  ) {
    kept = kept.map((file) => ({
      ...file,
      path: file.path.slice(top.length + 1),
    }));
  }
  kept = kept.filter((file) => !ignoredAt(file.path));
  // Before the checks below, which work on every path.
  if (kept.length > limits.maxFilesPerDeploy)
    throw new ApiError(
      "too_many_files",
      `The archive has ${kept.length} files; the limit is ${limits.maxFilesPerDeploy}.`,
      {
        details: {
          limit: "maxFilesPerDeploy",
          max: limits.maxFilesPerDeploy,
          actual: kept.length,
        },
      },
    );

  const files = new Set<string>();
  for (const { path } of kept) {
    const problem = checkPath(path, limits);
    if (problem !== null) throw invalidPath(path, problem);
    if (files.has(path))
      throw new ApiError(
        "duplicate_path",
        `The path ${JSON.stringify(path)} appears more than once.`,
        { details: { path } },
      );
    files.add(path);
  }
  // With "/" sorting before every other character, whatever is inside a path
  // comes right after it. One pass, however deep the paths are.
  const sorted = [...files].map((path) => path.replaceAll("/", "\0")).sort();
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.startsWith(`${sorted[i - 1]}\0`)) {
      const path = sorted[i]!.replaceAll("\0", "/");
      throw invalidArchive(
        "conflicting_paths",
        `${path} is inside something that is also a file.`,
      );
    }
  }
  if (kept.length === 0)
    throw invalidArchive("no_files", "The archive holds no file to deploy.");
  return kept;
}

/** The entry's bytes, giving up as soon as they pass a limit. */
function read(
  file: ZipFile,
  { path, entry }: Kept,
  limits: Limits,
  unpacked: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    file.openReadStream(entry, (error, stream: Readable) => {
      if (error) return reject(error);
      const chunks: Buffer[] = [];
      let size = 0;
      const stop = (problem: ApiError) => {
        stream.destroy();
        reject(problem);
      };
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limits.maxFileBytes)
          return stop(
            new ApiError(
              "file_too_large",
              `${path} is over the limit of ${limits.maxFileBytes} bytes per file.`,
              {
                details: {
                  limit: "maxFileBytes",
                  max: limits.maxFileBytes,
                  path,
                },
              },
            ),
          );
        if (unpacked + size > limits.maxDeployBytes)
          return stop(
            new ApiError(
              "site_too_large",
              `The files add up to over ${limits.maxDeployBytes} bytes.`,
              {
                details: {
                  limit: "maxDeployBytes",
                  max: limits.maxDeployBytes,
                },
              },
            ),
          );
        chunks.push(chunk);
      });
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

/**
 * Unpacks `zip`, handing each file's content to `store`, and returns the
 * manifest of the deploy. Throws the `ApiError` of the first refusal.
 */
export async function unpackArchive(
  zip: Uint8Array,
  limits: Limits,
  store: (hash: string, content: Buffer) => Promise<void>,
): Promise<SiteFile[]> {
  const buffer = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const notAZip = () =>
    invalidArchive("not_a_zip", "The upload is not a readable zip file.");
  try {
    const file = await open(buffer);
    const kept = select(await entries(file, limits), limits);
    const files: SiteFile[] = [];
    const stored = new Set<string>();
    const storing = new Set<Promise<void>>();
    let failed: StoreFailed | undefined;
    let unpacked = 0;
    try {
      for (const item of kept) {
        const content = await read(file, item, limits, unpacked);
        unpacked += content.length;
        const hash = createHash("sha256").update(content).digest("hex");
        files.push({ path: item.path, hash, size: content.length });
        if (stored.has(hash)) continue;
        stored.add(hash);
        while (storing.size >= PARALLEL_STORES) await Promise.race(storing);
        if (failed) break;
        const task: Promise<void> = store(hash, content)
          .catch((error: unknown) => {
            // The store failing is not the archive's fault.
            failed ??= new StoreFailed(error);
          })
          .finally(() => void storing.delete(task));
        storing.add(task);
      }
    } finally {
      // Nothing is left writing once the caller lets go of the site.
      await Promise.all(storing);
    }
    if (failed) throw failed;
    return files;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof StoreFailed) throw error.cause;
    throw notAZip();
  }
}

class StoreFailed extends Error {
  constructor(cause: unknown) {
    super("storing a file failed", { cause });
  }
}
