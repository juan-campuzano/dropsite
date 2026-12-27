import { loadConfig, type Config } from "../src/config.js";

export const TEST_SECRET = "0123456789abcdef0123456789abcdef-test-secret";
export const TEST_AUTH_SECRET = "fedcba9876543210fedcba9876543210-auth-secret";

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({
    DROPSITE_UPLOAD_SECRET: TEST_SECRET,
    DROPSITE_AUTH_SECRET: TEST_AUTH_SECRET,
    ...env,
  });
}

export interface ErrorJson {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: Record<string, unknown>;
  };
}

import { createApi } from "../src/api.js";
import type { Config as _Config } from "../src/config.js";
import type {
  AI,
  Realtime,
  Database,
  Registry,
  SiteStorage,
} from "../src/ports.js";
import {
  createMemoryAuth,
  createMemoryDatabase,
  type MemoryAuth,
  createMemoryRegistry,
  createMemoryStorage,
  type MemoryStorage,
  createRecordingStorage,
} from "../src/testing/index.js";
import { generateAccessToken, hashToken } from "../src/tokens.js";

/** A clock tests can move forward. */
export function testClock(start = new Date("2027-01-10T15:00:00.000Z")) {
  let now = start.getTime();
  const clock = () => new Date(now);
  clock.advance = (seconds: number) => {
    now += seconds * 1000;
  };
  return clock;
}

export const recordingStorage = createRecordingStorage;

export interface TestApi {
  app: ReturnType<typeof createApi>;
  registry: Registry;
  auth: MemoryAuth;
  clock: ReturnType<typeof testClock>;
  config: _Config;
  /** The memory storage, unless the test passed its own storage. */
  storage: MemoryStorage;
  database: Database;
  ana: { id: string; token: string };
  ben: { id: string; token: string };
  /** Sends a request as `as` (a token), with a JSON body when given. */
  call(
    method: string,
    path: string,
    as?: string,
    body?: unknown,
  ): Promise<Response>;
}

export async function testApi(
  options: {
    env?: Record<string, string>;
    storage?: SiteStorage;
    registry?: Registry;
    sdkScript?: string;
    ai?: AI;
    realtime?: Realtime;
  } = {},
): Promise<TestApi> {
  const registry = options.registry ?? createMemoryRegistry();
  const clock = testClock();
  const config = testConfig(options.env);
  const users: Record<"ana" | "ben", { id: string; token: string }> = {
    ana: { id: "usr_ana", token: generateAccessToken() },
    ben: { id: "usr_ben", token: generateAccessToken() },
  };
  const auth = createMemoryAuth(config);
  for (const [name, user] of Object.entries(users)) {
    await auth.createUser({
      id: user.id,
      name: name === "ana" ? "Ana" : "Ben",
      email: `${name}@example.com`,
      password: `${name}-password-123`,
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
  const memory = createMemoryStorage({ apiBaseUrl: config.apiBaseUrl, clock });
  const database = createMemoryDatabase();
  const app = createApi({
    config,
    registry,
    auth,
    database,
    storage: options.storage ?? memory,
    sdkScript: options.sdkScript,
    ai: options.ai,
    realtime: options.realtime,
    clock,
  });
  return {
    app,
    registry,
    auth,
    clock,
    config,
    database,
    storage: memory,
    ...users,
    call(method, path, as, body) {
      const headers: Record<string, string> = {};
      if (as) headers.Authorization = `Bearer ${as}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      return Promise.resolve(
        app.request(path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
    },
  };
}
