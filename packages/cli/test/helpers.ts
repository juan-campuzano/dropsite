import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  createApi,
  generateAccessToken,
  hashToken,
  loadConfig,
  type Registry,
} from "@dropsite/server";
import {
  createMemoryAuth,
  createMemoryRegistry,
  createMemoryStorage,
  type MemoryStorage,
  createMemoryDatabase,
} from "@dropsite/server/testing";
import type { CliIo } from "../src/io.js";
import type { Keychain } from "../src/keychain.js";
import { KeychainUnavailable } from "../src/keychain.js";
import { run } from "../src/main.js";

export const API_URL = "http://api.localhost:8080/v1";

export interface World {
  registry: Registry;
  /** The API's clock; tests may move it. */
  clock: TestClock;
  storage: MemoryStorage;
  app: ReturnType<typeof createApi>;
  ana: { id: string; token: string };
  ben: { id: string; token: string };
  home: string;
  /** Requests the CLI sent, for assertions. */
  requests: Array<{ method: string; url: string; headers: Headers }>;
  /** Replace to inject failures; defaults to the in-memory API. */
  fetch: typeof fetch;
}

/** An API (memory registry and storage) the CLI talks to through an injected fetch. */
export interface TestClock {
  (): Date;
  advance(ms: number): void;
}

export function testClock(): TestClock {
  let now = Date.parse("2027-01-10T15:00:00.000Z");
  const clock = (() => new Date(now)) as TestClock;
  clock.advance = (ms) => {
    now += ms;
  };
  return clock;
}

export async function world(env: Record<string, string> = {}): Promise<World> {
  const registry = createMemoryRegistry();
  const clock = testClock();
  const config = loadConfig({
    DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef-cli",
    DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth",
    ...env,
  });
  const storage = createMemoryStorage({ apiBaseUrl: config.apiBaseUrl });
  const auth = createMemoryAuth(config);
  const app = createApi({
    config,
    registry,
    auth,
    database: createMemoryDatabase(),
    storage,
    clock,
  });
  const users = {
    ana: { id: "usr_ana", token: generateAccessToken() },
    ben: { id: "usr_ben", token: generateAccessToken() },
  };
  for (const [name, user] of Object.entries(users)) {
    await auth.createUser({
      id: user.id,
      name: name === "ana" ? "Ana" : "Ben",
      email: `${name}@example.com`,
      emailVerified: true,
      canPublish: true,
      createdAt: clock().toISOString(),
    });
    await registry.createAccessToken({
      id: `tok_${name}`,
      userId: user.id,
      tokenHash: hashToken(user.token),
      label: null,
      createdAt: clock().toISOString(),
    });
  }
  const home = await fs.mkdtemp(path.join(tmpdir(), "dropsite-cli-"));
  const w: World = {
    registry,
    clock,
    storage,
    app,
    ...users,
    home,
    requests: [],
    fetch: async (input, init) => {
      const request = new Request(input, init);
      w.requests.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
      });
      return app.fetch(request);
    },
  };
  return w;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  env?: Record<string, string | undefined>;
  stdin?: string;
  tty?: boolean;
  answers?: string[];
  cwd?: string;
  /** The OS keychain the CLI sees; none by default. */
  keychain?: Keychain | null;
  stdoutTTY?: boolean;
  /** Called for each sleep, with the captured stderr so far. */
  onSleep?: (ms: number, stderr: string) => void | Promise<void>;
  opened?: string[];
}

/** An in-memory keychain, as the OS keychain would behave. */
export function memoryKeychain(): Keychain & {
  entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  return {
    entries,
    get: async (account) => entries.get(`dropsite/${account}`) ?? null,
    set: async (account, token) => {
      entries.set(`dropsite/${account}`, token);
    },
    delete: async (account) => entries.delete(`dropsite/${account}`),
  };
}

/** A keychain whose every call fails, as on a machine without one. */
export function brokenKeychain(): Keychain {
  const fail = async (): Promise<never> => {
    throw new KeychainUnavailable("no Secret Service");
  };
  return { get: fail, set: fail, delete: fail };
}

/** Runs the CLI in-process against `w`, with XDG_CONFIG_HOME inside `w.home`. */
export async function cli(
  w: World,
  argv: string[],
  options: RunOptions = {},
): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const answers = [...(options.answers ?? [])];
  const io: CliIo = {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    stdinIsTTY: options.tty ?? false,
    stdoutIsTTY: options.stdoutTTY ?? false,
    readStdin: async () => options.stdin ?? "",
    prompt: async (question) => {
      stderr += question;
      return answers.shift() ?? "";
    },
    env: { XDG_CONFIG_HOME: path.join(w.home, "config"), ...options.env },
    cwd: options.cwd ?? w.home,
    platform: "linux",
    homedir: w.home,
    fetch: (input, init) => w.fetch(input, init),
    sleep: async (ms) => {
      w.clock.advance(ms);
      await options.onSleep?.(ms, stderr);
    },
    keychain: options.keychain ?? null,
    hostname: "test-host",
    openBrowser: async (url) => {
      options.opened?.push(url);
    },
  };
  const code = await run(argv, io);
  return { code, stdout, stderr };
}

export const configFile = (w: World) =>
  path.join(w.home, "config", "dropsite", "config.json");

export async function loggedIn(
  w: World,
  who: "ana" | "ben" = "ana",
): Promise<void> {
  const res = await cli(w, ["login", "--with-token", "--api-url", API_URL], {
    stdin: `${w[who].token}\n`,
  });
  if (res.code !== 0) throw new Error(`login failed: ${res.stderr}`);
}
