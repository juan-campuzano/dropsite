import { describe, expect, test } from "vitest";
import { createApi } from "../src/api.js";
import { createKeyedMutex } from "../src/mutex.js";
import type { SiteStorage } from "../src/ports.js";
import {
  createMemoryAuth,
  createMemoryDatabase,
  createMemoryRegistry,
  createMemoryStorage,
} from "../src/testing/index.js";
import { generateAccessToken, hashToken } from "../src/tokens.js";
import { testClock, testConfig } from "./helpers.js";

/** An API whose next locked operation can be preceded by another change. */
async function setup() {
  const config = testConfig();
  const clock = testClock();
  const registry = createMemoryRegistry();
  const auth = createMemoryAuth(config);
  const memory = createMemoryStorage({
    apiBaseUrl: config.apiBaseUrl,
    clock,
  });
  const written: [string, string, string][] = [];
  let failNextWrite = false;
  const storage: SiteStorage = {
    ...memory,
    async setVisibility(site, visibility, siteId) {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error("the edge store is down");
      }
      written.push([site, visibility, siteId]);
      await memory.setVisibility(site, visibility, siteId);
    },
  };
  const mutex = createKeyedMutex();
  let before: (() => Promise<unknown>) | undefined;
  const app = createApi({
    config,
    registry,
    auth,
    database: createMemoryDatabase(),
    storage,
    clock,
    siteLock: async (site, fn) => {
      const first = before;
      before = undefined;
      await first?.();
      return mutex(site, fn);
    },
  });
  const token = generateAccessToken();
  const createdAt = clock().toISOString();
  await auth.createUser({
    id: "usr_ana",
    name: "Ana",
    email: "ana@example.com",
    password: "ana-password-123",
    emailVerified: true,
    canPublish: true,
    createdAt,
  });
  await registry.createAccessToken({
    id: "tok_ana",
    userId: "usr_ana",
    tokenHash: hashToken(token),
    label: null,
    createdAt,
  });
  const call = (method: string, path: string, body?: unknown) =>
    Promise.resolve(
      app.request(path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  return {
    call,
    registry,
    clock,
    written,
    beforeNextLock: (fn: () => Promise<unknown>) => {
      before = fn;
    },
    failNextWrite: () => {
      failNextWrite = true;
    },
  };
}

describe("changes to a site that race (spec/milestone-3/api.md#runtime)", () => {
  test("nothing is written for a site deleted while a change waited", async () => {
    const t = await setup();
    await t.call("POST", "/v1/sites", { name: "my-site" });
    const remove = () => {
      const now = t.clock();
      return t.registry.deleteSite("my-site", { now, cooldownUntil: now });
    };
    t.beforeNextLock(remove);
    const before = t.written.length;
    const res = await t.call("PATCH", "/v1/sites/my-site", {
      visibility: "public",
    });
    expect(res.status).toBe(404);
    expect(t.written).toHaveLength(before);
  });

  test("a delete that waited does not remove a site claimed again", async () => {
    const t = await setup();
    await t.call("POST", "/v1/sites", { name: "my-site" });
    t.beforeNextLock(async () => {
      const now = t.clock();
      await t.registry.deleteSite("my-site", { now, cooldownUntil: now });
      t.clock.advance(1);
      await t.registry.claimSite("my-site", "usr_ana", {
        now: t.clock(),
        maxSites: 20,
        visibility: "private",
      });
    });
    expect((await t.call("DELETE", "/v1/sites/my-site")).status).toBe(404);
    expect(await t.registry.getSite("my-site")).not.toBeNull();
  });

  test("claiming again, or repeating a change, repairs a failed edge write", async () => {
    const t = await setup();
    t.failNextWrite();
    expect(
      (await t.call("POST", "/v1/sites", { name: "my-site" })).status,
    ).toBe(500);
    expect(
      (await t.call("POST", "/v1/sites", { name: "my-site" })).status,
    ).toBe(200);
    expect(t.written.at(-1)?.slice(0, 2)).toEqual(["my-site", "private"]);

    t.failNextWrite();
    const publish = () =>
      t.call("PATCH", "/v1/sites/my-site", { visibility: "public" });
    expect((await publish()).status).toBe(500);
    expect((await publish()).status).toBe(200);
    expect(t.written.at(-1)?.slice(0, 2)).toEqual(["my-site", "public"]);
  });
});
