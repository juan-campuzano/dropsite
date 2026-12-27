import { createHash } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import {
  createApi,
  generateAccessToken,
  hashToken,
  loadConfig,
} from "@dropsite/server";
import {
  createMemoryAuth,
  createMemoryDatabase,
  createMemoryRegistry,
  createMemoryStorage,
} from "@dropsite/server/testing";
import { createPostgresSiteLock, type PostgresSiteLock } from "../src/index.js";

const url = process.env.DATABASE_URL_TEST;
if (!url && process.env.CI) {
  throw new Error(
    "DATABASE_URL_TEST must be set in CI to run the db-postgres tests.",
  );
}

const locks: PostgresSiteLock[] = [];
afterAll(async () => {
  await Promise.all(locks.map((l) => l.close()));
});

/** A lock of its own, as another server instance would hold. */
function instanceLock(): PostgresSiteLock {
  const lock = createPostgresSiteLock({ connectionString: url! });
  locks.push(lock);
  return lock;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Two API instances sharing everything but their in-process state. */
async function twoInstances() {
  const config = loadConfig({
    DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef-test-secret",
    DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth-secret",
  });
  const registry = createMemoryRegistry();
  const auth = createMemoryAuth(config);
  const database = createMemoryDatabase();
  const memory = createMemoryStorage({
    apiBaseUrl: config.apiBaseUrl,
    clock: () => new Date(),
  });
  const events: string[] = [];
  const slow = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    events.push(`${name} start`);
    await wait(150);
    const result = await fn();
    events.push(`${name} end`);
    return result;
  };
  const storage: typeof memory = {
    ...memory,
    activate: (...args) => slow("activate", () => memory.activate(...args)),
    removeSite: (site) => slow("remove", () => memory.removeSite(site)),
  };
  const token = generateAccessToken();
  const createdAt = new Date().toISOString();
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
  const apps = [0, 1].map(() =>
    createApi({
      config,
      registry,
      auth,
      database,
      storage,
      siteLock: instanceLock().run,
    }),
  );
  const [first, second] = apps as [(typeof apps)[0], (typeof apps)[0]];
  const call = (
    app: typeof first,
    method: string,
    path: string,
    body?: unknown,
  ) =>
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

  /** A site with a deploy that is uploaded and ready to finalize. */
  async function readyDeploy(site: string): Promise<string> {
    await call(first, "POST", "/v1/sites", { name: site });
    const content = "<h1>hi</h1>";
    const res = await call(first, "POST", `/v1/sites/${site}/deploys`, {
      files: [
        {
          path: "index.html",
          hash: createHash("sha256").update(content).digest("hex"),
          size: Buffer.byteLength(content),
        },
      ],
    });
    const deploy = (await res.json()) as {
      id: string;
      uploads: {
        url: string;
        method: string;
        headers: Record<string, string>;
      }[];
    };
    for (const u of deploy.uploads)
      await first.request(new URL(u.url).pathname, {
        method: u.method,
        headers: u.headers,
        body: content,
      });
    return deploy.id;
  }

  return { first, second, call, readyDeploy, events };
}

describe.skipIf(!url)("sites are locked across instances", () => {
  test("M3-API-002 two instances finalizing a deploy of one site run one at a time", async () => {
    const { first, second, call, readyDeploy, events } = await twoInstances();
    const id = await readyDeploy("lock-site");
    const finalize = `/v1/sites/lock-site/deploys/${id}/finalize`;
    const results = await Promise.all([
      call(first, "POST", finalize),
      call(second, "POST", finalize),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    // The second saw the deploy already finalized: one activation.
    expect(events).toEqual(["activate start", "activate end"]);
  });

  test("M3-API-002 a delete waits for a finalize running on another instance", async () => {
    const { first, second, call, readyDeploy, events } = await twoInstances();
    const id = await readyDeploy("doomed-site");
    const finalizing = call(
      first,
      "POST",
      `/v1/sites/doomed-site/deploys/${id}/finalize`,
    );
    while (!events.includes("activate start")) await wait(5);
    const deleting = call(second, "DELETE", "/v1/sites/doomed-site");
    expect((await finalizing).status).toBe(200);
    expect((await deleting).status).toBe(204);
    expect(events).toEqual([
      "activate start",
      "activate end",
      "remove start",
      "remove end",
    ]);
  });

  test("another site is not held back, and a failed operation frees the lock", async () => {
    const a = instanceLock();
    const b = instanceLock();
    let release!: () => void;
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => (entered = resolve));
    const held = a.run("held-site", () => {
      entered();
      return new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    expect(await b.run("free-site", async () => "done")).toBe("done");
    release();
    await held;
    await expect(
      a.run("held-site", () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    expect(await b.run("held-site", async () => "again")).toBe("again");
  });
});
