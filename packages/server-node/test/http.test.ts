import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApi, loadConfig } from "@dropsite/server";
import {
  createMemoryRegistry,
  createRecordingStorage,
} from "@dropsite/server/testing";

/**
 * The API over a real Node HTTP server, as dropsite-server runs it. Catches
 * differences between app.request() and @hono/node-server.
 */
describe("the API over @hono/node-server", () => {
  let server: ReturnType<typeof serve>;
  let base: string;

  beforeAll(async () => {
    const config = loadConfig({
      DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef",
    });
    const app = createApi({
      config,
      registry: createMemoryRegistry(),
      storage: createRecordingStorage(),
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
});
