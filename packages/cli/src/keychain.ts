import { spawn } from "node:child_process";

/**
 * The OS keychain (spec/milestone-2/cli.md#credentials): service `dropsite`,
 * account = the API URL. Every method rejects with `KeychainUnavailable` when
 * the platform has no usable keychain.
 */
export interface Keychain {
  /** The stored token, or null when there is none for `account`. */
  get(account: string): Promise<string | null>;
  set(account: string, token: string): Promise<void>;
  /** Removes the token; false when there was none. */
  delete(account: string): Promise<boolean>;
}

export const KEYCHAIN_SERVICE = "dropsite";

export class KeychainUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeychainUnavailable";
  }
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program with `input` on stdin; never puts secrets in its arguments. */
function runProgram(
  command: string,
  args: string[],
  input = "",
  timeoutMs = 15_000,
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new KeychainUnavailable(`${command} did not answer in time.`));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new KeychainUnavailable(`${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const unavailable = (ran: Ran, what: string) =>
  new KeychainUnavailable(
    `${what} failed: ${(ran.stderr || ran.stdout).trim() || `exit ${ran.code}`}`,
  );

/** macOS: the `security` tool, fed through `security -i` so the token stays off the command line. */
function macKeychain(): Keychain {
  const quote = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;
  return {
    async get(account) {
      const ran = await runProgram("security", [
        "find-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        account,
        "-w",
      ]);
      if (ran.code === 44) return null; // errSecItemNotFound
      if (ran.code !== 0) throw unavailable(ran, "security");
      return ran.stdout.replace(/\r?\n$/, "") || null;
    },
    async set(account, token) {
      const ran = await runProgram(
        "security",
        ["-i"],
        `add-generic-password -U -s ${quote(KEYCHAIN_SERVICE)} -a ${quote(account)} -l ${quote(`dropsite (${account})`)} -w ${quote(token)}\n`,
      );
      if (ran.code !== 0 || /error/i.test(ran.stderr))
        throw unavailable(ran, "security");
    },
    async delete(account) {
      const ran = await runProgram("security", [
        "delete-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        account,
      ]);
      if (ran.code === 44) return false;
      if (ran.code !== 0) throw unavailable(ran, "security");
      return true;
    },
  };
}

/** Linux: the Secret Service through `secret-tool` (libsecret). */
function secretServiceKeychain(): Keychain {
  const attrs = (account: string) => [
    "service",
    KEYCHAIN_SERVICE,
    "account",
    account,
  ];
  return {
    async get(account) {
      const ran = await runProgram("secret-tool", [
        "lookup",
        ...attrs(account),
      ]);
      // secret-tool exits 1 with no output when nothing matches.
      if (ran.code !== 0 && ran.stderr.trim() === "") return null;
      if (ran.code !== 0) throw unavailable(ran, "secret-tool");
      return ran.stdout.replace(/\r?\n$/, "") || null;
    },
    async set(account, token) {
      const ran = await runProgram(
        "secret-tool",
        ["store", `--label=dropsite (${account})`, ...attrs(account)],
        token,
      );
      if (ran.code !== 0) throw unavailable(ran, "secret-tool");
    },
    async delete(account) {
      const had = (await this.get(account)) !== null;
      const ran = await runProgram("secret-tool", ["clear", ...attrs(account)]);
      if (ran.code !== 0 && ran.stderr.trim() !== "")
        throw unavailable(ran, "secret-tool");
      return had;
    },
  };
}

/**
 * Windows: Credential Manager through the Windows Runtime PasswordVault in
 * Windows PowerShell. The account and token travel on stdin.
 */
function windowsKeychain(): Keychain {
  const prelude = `$ErrorActionPreference = 'Stop'
[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]
$vault = New-Object Windows.Security.Credentials.PasswordVault
$lines = [Console]::In.ReadToEnd() -split "\`n"
$account = $lines[0].Trim()
function Find-Credential { try { $vault.Retrieve('${KEYCHAIN_SERVICE}', $account) } catch { $null } }
`;
  const powershell = (script: string, input: string) =>
    runProgram(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", prelude + script],
      input,
    );
  return {
    async get(account) {
      const ran = await powershell(
        `$c = Find-Credential; if ($c) { $c.RetrievePassword(); [Console]::Out.Write($c.Password) }`,
        `${account}\n`,
      );
      if (ran.code !== 0) throw unavailable(ran, "PowerShell");
      return ran.stdout || null;
    },
    async set(account, token) {
      const ran = await powershell(
        `$c = Find-Credential; if ($c) { $vault.Remove($c) }
$vault.Add((New-Object Windows.Security.Credentials.PasswordCredential('${KEYCHAIN_SERVICE}', $account, $lines[1].Trim())))`,
        `${account}\n${token}\n`,
      );
      if (ran.code !== 0) throw unavailable(ran, "PowerShell");
    },
    async delete(account) {
      const ran = await powershell(
        `$c = Find-Credential; if ($c) { $vault.Remove($c); [Console]::Out.Write('removed') }`,
        `${account}\n`,
      );
      if (ran.code !== 0) throw unavailable(ran, "PowerShell");
      return ran.stdout.includes("removed");
    },
  };
}

/** The keychain of this platform, or null when dropsite knows none for it. */
export function systemKeychain(platform: NodeJS.Platform): Keychain | null {
  switch (platform) {
    case "darwin":
      return macKeychain();
    case "linux":
    case "freebsd":
      return secretServiceKeychain();
    case "win32":
      return windowsKeychain();
    default:
      return null;
  }
}
