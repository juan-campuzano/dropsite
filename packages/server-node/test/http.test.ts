import { serve } from "@hono/node-server";
import { createHash } from "node:crypto";
import { Agent, request } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createApi,
  generateAccessToken,
  hashToken,
  loadConfig,
} from "@dropsite/server";
import {
  createMemoryAuth,
  createMemoryRegistry,
  createMemoryStorage,
  createMemoryDatabase,
} from "@dropsite/server/testing";

/**
 * The API over a real Node HTTP server, as dropsite-server runs it. Catches
 * differences between app.request() and @hono/node-server.
 */
describe("the API over @hono/node-server", () => {
  let server: ReturnType<typeof serve>;
  let base: string;
  const token = generateAccessToken();

  beforeAll(async () => {
    const config = loadConfig({
      DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef",
      DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-auth",
    });
    const registry = createMemoryRegistry();
    const auth = createMemoryAuth(config);
    const now = new Date().toISOString();
    await auth.createUser({
      id: "usr_ana",
      name: "Ana",
      email: "ana@example.com",
      emailVerified: true,
      canPublish: true,
      createdAt: now,
    });
    await registry.createAccessToken({
      id: "tok_ana",
      userId: "usr_ana",
      tokenHash: hashToken(token),
      label: null,
      createdAt: now,
    });
    const app = createApi({
      config,
      registry,
      auth,
      database: createMemoryDatabase(),
      storage: createMemoryStorage({ apiBaseUrl: config.apiBaseUrl }),
    });
    await new Promise<void>((resolve) => {
      server = serve({ fetch: app.fetch, port: 0 }, () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
  });

  test("M1-AUTH-001 a 401 carries WWW-Authenticate: Bearer over real HTTP", async () => {
    const res = await fetch(`${base}/v1/sites`);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("a 405 carries Allow over real HTTP", async () => {
    const res = await fetch(`${base}/healthz`, { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });

  test("a refused upload with a long body leaves the kept-alive connection usable", async () => {
    // Behind Caddy, a connection closed after a refused body made the next
    // request on it answer 502 (found by the conformance suite).
    const auth = { authorization: `Bearer ${token}` };
    await fetch(`${base}/v1/sites`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ name: "keep-alive" }),
    });
    const created = (await (
      await fetch(`${base}/v1/sites/keep-alive/deploys`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          files: [
            {
              path: "a.txt",
              hash: createHash("sha256").update("abcd").digest("hex"),
              size: 4,
            },
          ],
        }),
      })
    ).json()) as { uploads: Array<{ url: string }> };
    const uploadPath = new URL(created.uploads[0]!.url).pathname;

    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const send = (method: string, path: string, body?: Buffer) =>
      new Promise<{ status: number; socket: Socket; reused: boolean }>(
        (resolve, reject) => {
          const req = request(
            `${base}${path}`,
            {
              method,
              agent,
              headers: body ? { "content-length": body.length } : {},
            },
            (res) => {
              res.resume();
              res.on("end", () =>
                resolve({
                  status: res.statusCode!,
                  socket: req.socket!,
                  reused: req.reusedSocket,
                }),
              );
            },
          );
          req.on("error", reject);
          req.end(body);
        },
      );
    try {
      const refused = await send("PUT", uploadPath, Buffer.alloc(2_000_000, 1));
      expect(refused.status).toBe(422);
      let closed = false;
      refused.socket.once("close", () => {
        closed = true;
      });
      // Longer than @hono/node-server's 500 ms drain timeout.
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(closed).toBe(false);
      const next = await send("GET", "/healthz");
      expect(next.status).toBe(200);
      expect(next.reused).toBe(true);
    } finally {
      agent.destroy();
    }
  });
});
