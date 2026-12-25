import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CliError, EXIT } from "./errors.js";

export const PROJECT_FILE = "dropsite.json";

export interface ProjectFile {
  /** Absolute path of the dropsite.json. */
  file: string;
  site?: string;
  dir?: string;
  raw: Record<string, unknown>;
}

export async function readProjectFile(
  file: string,
): Promise<ProjectFile | null> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new CliError(
      "io_error",
      `Could not read ${file}: ${(error as Error).message}`,
      EXIT.failure,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CliError("io_error", `${file} is not valid JSON.`, EXIT.failure);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CliError(
      "io_error",
      `${file} must hold a JSON object such as {"site": "my-site"}.`,
      EXIT.failure,
    );
  }
  const obj = raw as Record<string, unknown>;
  return {
    file,
    raw: obj,
    site: typeof obj.site === "string" ? obj.site : undefined,
    dir: typeof obj.dir === "string" ? obj.dir : undefined,
  };
}

/** The nearest dropsite.json in `start` or any folder above it. */
export async function findProjectFile(
  start: string,
): Promise<ProjectFile | null> {
  let dir = path.resolve(start);
  for (;;) {
    const found = await readProjectFile(path.join(dir, PROJECT_FILE));
    if (found) return found;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
