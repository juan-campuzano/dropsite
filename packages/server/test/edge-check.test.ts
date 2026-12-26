import { beforeEach, describe, expect, test } from "vitest";
import { createEdgeCheckApp } from "../src/edge-check.js";
import { PLATFORM_404_HTML } from "../src/pages.js";
import type { Registry } from "../src/ports.js";
import { createSiteAuth } from "../src/site-auth.js";
import { testApi, testConfig, type TestApi } from "./helpers.js";

describe("edge check (spec/milestone-2/edge.md#docker-edge)", () => {
  let t: TestApi;
  let edge: ReturnType<typeof createEdgeCheckApp>;
  let siteId: string;
  const now = () => Math.floor(t.clock().getTime() / 1000);

  beforeEach(async () => {
    t = await testApi({ env: { DROPSITE_EDGE_SESSION_SECONDS: "5" } });
    edge = createEdgeCheckApp({
      config: t.config,
      registry: t.registry,
      auth: t.auth,
      clock: t.clock,
    });
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    await t.call("POST", "/v1/sites", t.ana.token, {
      name: "open-site",
      visibility: "public",
    });
    siteId = (await t.registry.getSite("my-site"))!.id;
    await t.call("POST", "/v1/sites/my-site/invites", t.ana.token, {
      email: "ben@example.com",
    });
    await t.registry.grantConsent(t.ben.id, siteId, { now: t.clock() });
  });

  const cookie = (
    claims: Partial<{ site: string; iat: number; sub: string }> = {},
  ) =>
    `ds_site=${createSiteAuth(t.config).signSession({
      site: "my-site",
      sid: siteId,
      sub: t.ben.id,
      iat: now(),
      ...claims,
    })}`;

  const check = (
    host: string,
    uri = "/",
    headers: Record<string, string> = {},
  ) =>
    edge.request("http://server:3001/edge-check", {
      headers: {
        "X-Forwarded-Host": host,
        "X-Forwarded-Uri": uri,
        "X-Forwarded-Method": "GET",
        ...headers,
      },
    });

  test("a public site is allowed without a session", async () => {
    const res = await check("open-site.apps.localhost:8080");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  test("unclaimed, reserved and invalid names answer the platform 404, byte for byte", async () => {
    for (const host of [
      "free-name.apps.localhost:8080",
      "www.apps.localhost:8080",
      "a--b.apps.localhost:8080",
    ]) {
      const res = await check(host);
      expect(res.status, host).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(await res.text()).toBe(PLATFORM_404_HTML);
    }
  });

  test("without a session a private site redirects to /_ds/login with the encoded path and query", async () => {
    for (const [uri, encoded] of [
      ["/", "%2F"],
      ["/docs?x=1", "%2Fdocs%3Fx%3D1"],
      ["/missing.txt", "%2Fmissing.txt"],
    ]) {
      const res = await check("my-site.apps.localhost:8080", uri);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`/_ds/login?return=${encoded}`);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  test("a member's fresh session is allowed and sets no cookie", async () => {
    const res = await check("my-site.apps.localhost:8080", "/", {
      Cookie: cookie(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("M2-SESSION-005 a session older than the edge window, or of a member who lost access, is redirected", async () => {
    const old = await check("my-site.apps.localhost:8080", "/", {
      Cookie: cookie({ iat: now() - 6 }),
    });
    expect(old.status).toBe(302);
    await t.registry.removeInvite(siteId, "ben@example.com");
    const revoked = await check("my-site.apps.localhost:8080", "/", {
      Cookie: cookie(),
    });
    expect(revoked.status).toBe(302);
  });

  test("a session for another site or with a forged signature is redirected", async () => {
    const other = await check("my-site.apps.localhost:8080", "/", {
      Cookie: cookie({ site: "open-site" }),
    });
    expect(other.status).toBe(302);
    const good = cookie();
    const forged = good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA");
    const res = await check("my-site.apps.localhost:8080", "/", {
      Cookie: forged,
    });
    expect(res.status).toBe(302);
  });

  test("the check answers 503 when it cannot run", async () => {
    const broken = createEdgeCheckApp({
      config: testConfig(),
      registry: {
        getSite: () => Promise.reject(new Error("database down")),
      } as unknown as Registry,
      auth: t.auth,
    });
    const res = await broken.request("http://server:3001/edge-check", {
      headers: { "X-Forwarded-Host": "my-site.apps.localhost:8080" },
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("M2-DOCKER-004 the public API does not serve the edge check", async () => {
    const res = await t.app.request("http://api.localhost:8080/edge-check", {
      headers: { "X-Forwarded-Host": "open-site.apps.localhost:8080" },
    });
    expect(res.status).toBe(404);
  });
});
