import { hostname } from "node:os";
import { systemKeychain, type Keychain } from "./keychain.js";
/** Everything a command touches outside its arguments, so tests can replace it. */
export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Whether stdin is an interactive terminal. */
  stdinIsTTY: boolean;
  /** Whether stdout is a terminal (a browser may be opened for login). */
  stdoutIsTTY: boolean;
  /** Reads all of stdin (non-interactive input such as a piped token). */
  readStdin: () => Promise<string>;
  /** Asks a question on the terminal. `hidden` does not echo the answer. */
  prompt: (question: string, options?: { hidden?: boolean }) => Promise<string>;
  env: Record<string, string | undefined>;
  cwd: string;
  platform: NodeJS.Platform;
  homedir: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** The OS keychain, or null when the platform has none dropsite supports. */
  keychain: Keychain | null;
  hostname: string;
  /** Opens a URL in the default browser; failures are ignored by callers. */
  openBrowser: (url: string) => Promise<void>;
}

export function realIo(): CliIo {
  return {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    prompt: (question, options) =>
      terminalPrompt(question, options?.hidden ?? false),
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    homedir: process.env.HOME ?? process.env.USERPROFILE ?? "",
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    keychain: systemKeychain(process.platform),
    hostname: hostname(),
    openBrowser: (url) => openInBrowser(url),
  };
}

/** Opens `url` with the platform's opener, without waiting for the browser. */
async function openInBrowser(url: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args as string[], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", reject);
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

async function terminalPrompt(
  question: string,
  hidden: boolean,
): Promise<string> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: true,
  });
  if (hidden) {
    // Echo nothing while the user types the answer.
    const write = (rl as unknown as { _writeToOutput: (s: string) => void })
      ._writeToOutput;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput =
      (s: string) => {
        if (s.startsWith(question)) write.call(rl, question);
      };
  }
  try {
    return await new Promise<string>((resolve) =>
      rl.question(question, resolve),
    );
  } finally {
    if (hidden) process.stderr.write("\n");
    rl.close();
  }
}
