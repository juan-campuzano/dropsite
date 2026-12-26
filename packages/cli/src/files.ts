import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CliError, EXIT } from "./errors.js";
import { pathProblem } from "./paths.js";
import { PROJECT_FILE } from "./project.js";

export interface LocalFile {
  /** Path in the site, with `/` separators. */
  path: string;
  /** Absolute path on disk. */
  absolute: string;
  size: number;
  hash: string;
}

const SKIPPED_NAMES = new Set([
  ".git",
  "node_modules",
  PROJECT_FILE,
  ".DS_Store",
  "Thumbs.db",
]);

/**
 * Files for the project or a coding agent, not for visitors: skipped at the
 * root of the deployed folder only (spec/milestone-2/cli.md#dropsite-deploy).
 */
const ROOT_SKIPPED_NAMES = new Set(["AGENTS.md", "CLAUDE.md"]);

/**
 * Walks `root` with the collection rules of spec/milestone-1/cli.md: skips
 * .git, node_modules, dropsite.json, .DS_Store, Thumbs.db and dot-names
 * (except .well-known at the root), AGENTS.md and CLAUDE.md at the root, and
 * symbolic links (with a warning).
 */
export async function collectFiles(
  root: string,
  warn: (message: string) => void,
): Promise<Array<Omit<LocalFile, "hash">>> {
  const files: Array<Omit<LocalFile, "hash">> = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (SKIPPED_NAMES.has(entry.name)) continue;
      if (prefix === "" && ROOT_SKIPPED_NAMES.has(entry.name)) continue;
      if (
        entry.name.startsWith(".") &&
        !(prefix === "" && entry.name === ".well-known" && entry.isDirectory())
      ) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        warn(`skipping symbolic link ${relative}`);
        continue;
      }
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        const problem = pathProblem(relative);
        if (problem) {
          throw new CliError(
            "usage",
            `Cannot deploy ${relative}: ${problem}.`,
            EXIT.usage,
            {
              details: { path: relative },
            },
          );
        }
        const stat = await fs.stat(absolute);
        files.push({ path: relative, absolute, size: stat.size });
      }
    }
  }
  await walk(root, "");
  return files;
}

/** SHA-256 of a file, streamed. */
export function hashFile(absolute: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(absolute)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
