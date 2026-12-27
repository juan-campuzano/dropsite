import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { config } from "./config.js";
import { edgeChanged } from "./transport.js";

export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** A fresh, empty CLI configuration directory. */
export const freshHome = () =>
  mkdtempSync(path.join(tmpdir(), "dropsite-conformance-"));

const noteEdgeChange = (args: string[]) => {
  if (["deploy", "rm", "visibility"].includes(args[0]!)) edgeChanged();
};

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
  noteEdgeChange(args);
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

export const loginArgs = () => [
  "login",
  "--with-token",
  "--api-url",
  config.apiUrl,
];

/**
 * Starts the built CLI without waiting, for commands that wait on something
 * the test does meanwhile (the device-flow login). `onStderr` sees stderr as
 * it grows.
 */
export function dropsiteAsync(
  home: string,
  args: string[],
  options: {
    env?: Record<string, string>;
    onStderr?: (stderr: string) => void;
  } = {},
): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [config.cli, ...args], {
      cwd: home,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, "config"),
        DROPSITE_CREDENTIAL_STORE: "file",
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
      options.onStderr?.(stderr);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      noteEdgeChange(args);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}
