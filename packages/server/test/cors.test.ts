import { beforeEach, describe, expect, test } from "vitest";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

const SITE = "http://my-site.apps.localhost:8080";
const OTHER = "http://other-site.apps.localhost:8080";
const DOCS = "/v1/sites/my-site/collections/x/documents";

describe("CORS on the API (spec/milestone-2/site-sign-in.md#cors-on-the-api)", () => {
  let t: TestApi;

  beforeEach(async () => {
    t = await testApi();
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
  });

  const preflight = (path: string, origin: string) =>
    t.app.request(path, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });

  test("M2-CORS-001 a preflight from the site's origin answers 204 with the allowed methods and headers", async () => {
    const res = await preflight(DOCS, SITE);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(res.headers.get("access-control-allow-methods")).toBe(
      "GET, POST, PATCH, DELETE",
    );
    expect(res.headers.get("access-control-allow-headers")).toBe(
      "Authorization, Content-Type",
    );
    expect(res.headers.get("access-control-max-age")).toBe("600");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("vary")).toBe("Origin");
    const files = await preflight("/v1/sites/my-site/files", SITE);
    expect(files.status).toBe(204);
  });

  test("M2-CORS-002 a preflight from another site's origin answers 403 origin_not_allowed without CORS headers", async () => {
    for (const origin of [OTHER, "https://evil.example", "null"]) {
      const res = await preflight(DOCS, origin);
      expect(res.status).toBe(403);
      expect(((await res.json()) as ErrorJson).error.code).toBe(
        "origin_not_allowed",
      );
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  test("M2-CORS-003 an error answer to the site's origin carries Access-Control-Allow-Origin", async () => {
    const res = await t.app.request(DOCS, { headers: { Origin: SITE } });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(SITE);
    const other = await t.app.request(DOCS, { headers: { Origin: OTHER } });
    expect(other.status).toBe(401);
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("M2-CORS-004 other operations send no CORS headers", async () => {
    for (const [method, path] of [
      ["GET", "/v1/sites"],
      ["GET", "/v1/sites/my-site"],
      ["GET", "/v1/me"],
    ]) {
      const res = await t.app.request(path, {
        method,
        headers: { Origin: SITE, Authorization: `Bearer ${t.ana.token}` },
      });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
