import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { config } from "./config.js";

export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** A fresh, empty CLI configuration directory. */
export const freshHome = () =>
  mkdtempSync(path.join(tmpdir(), "dropsite-conformance-"));

/** Runs the built CLI with no terminal on stdin and the given config home. */
export function dropsite(
  home: string,
  args: string[],
  options: { stdin?: string; cwd?: string; env?: Record<string, string> } = {},
): CliRun {
  const res = spawnSync(process.execPath, [config.cli, ...args], {
    cwd: options.cwd ?? home,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, "config"),
      // The config file, as in CI and containers: never the machine's keychain.
      DROPSITE_CREDENTIAL_STORE: "file",
      ...options.env,
    },
    input: options.stdin ?? "",
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

export const loginArgs = () => [
  "login",
  "--with-token",
  "--api-url",
  config.apiUrl,
];
