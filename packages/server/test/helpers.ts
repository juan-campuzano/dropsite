import { loadConfig, type Config } from "../src/config.js";

export const TEST_SECRET = "0123456789abcdef0123456789abcdef-test-secret";

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ DROPSITE_UPLOAD_SECRET: TEST_SECRET, ...env });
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
import type { Registry, SiteStorage } from "../src/ports.js";
import {
  createMemoryRegistry,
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
  clock: ReturnType<typeof testClock>;
  config: _Config;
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
  } = {},
): Promise<TestApi> {
  const registry = options.registry ?? createMemoryRegistry();
  const clock = testClock();
  const config = testConfig(options.env);
  const users: Record<"ana" | "ben", { id: string; token: string }> = {
    ana: { id: "usr_ana", token: generateAccessToken() },
    ben: { id: "usr_ben", token: generateAccessToken() },
  };
  for (const [name, user] of Object.entries(users)) {
    await registry.createUser({
      id: user.id,
      name: name === "ana" ? "Ana" : "Ben",
      email: `${name}@example.com`,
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
  const app = createApi({
    config,
    registry,
    storage: options.storage ?? recordingStorage(),
    clock,
  });
  return {
    app,
    registry,
    clock,
    config,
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
