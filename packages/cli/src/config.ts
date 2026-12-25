import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CliError, EXIT } from "./errors.js";
import type { CliIo } from "./io.js";

export interface StoredConfig {
  apiUrl?: string;
  token?: string;
}

/** `dropsite/config.json` under the user config directory (spec/milestone-1/cli.md). */
export function configPath(io: CliIo): string {
  const base =
    io.platform === "win32"
      ? io.env.APPDATA || path.join(io.homedir, "AppData", "Roaming")
      : io.env.XDG_CONFIG_HOME || path.join(io.homedir, ".config");
  return path.join(base, "dropsite", "config.json");
}

export async function readConfig(io: CliIo): Promise<StoredConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath(io), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new CliError(
      "io_error",
      `Could not read ${configPath(io)}: ${(error as Error).message}`,
      EXIT.failure,
    );
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as StoredConfig)
      : {};
  } catch {
    throw new CliError(
      "io_error",
      `${configPath(io)} is not valid JSON. Fix or delete it.`,
      EXIT.failure,
    );
  }
}

/** Writes the configuration with mode 0600, replacing the file in one rename. */
export async function writeConfig(
  io: CliIo,
  config: StoredConfig,
): Promise<void> {
  const file = configPath(io);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
    });
    await fs.chmod(temp, 0o600);
    await fs.rename(temp, file);
  } catch (error) {
    throw new CliError(
      "io_error",
      `Could not write ${file}: ${(error as Error).message}`,
      EXIT.failure,
    );
  }
}
