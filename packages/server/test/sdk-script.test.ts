import { describe, expect, test } from "vitest";
import { testApi } from "./helpers.js";

const SITE = "http://my-site.apps.localhost:8080";
const SCRIPT = "window.dropsite = {};";

describe("/_ds/sdk.js (spec/milestone-2/sdk.md#loading)", () => {
  test("M2-EDGE-008 a private site serves the SDK without a session, with caching headers", async () => {
    const t = await testApi({ sdkScript: SCRIPT });
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    const res = await t.app.request(`${SITE}/_ds/sdk.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/javascript; charset=utf-8",
    );
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe(SCRIPT);
    const etag = res.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]+"$/);

    const again = await t.app.request(`${SITE}/_ds/sdk.js`, {
      headers: { "If-None-Match": etag },
    });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");

    const head = await t.app.request(`${SITE}/_ds/sdk.js`, { method: "HEAD" });
    expect(head.status).toBe(200);

    const post = await t.app.request(`${SITE}/_ds/sdk.js`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  test("an unclaimed name, or a server without the built SDK, answers the platform 404", async () => {
    const t = await testApi({ sdkScript: SCRIPT });
    const unclaimed = await t.app.request(
      "http://free-name.apps.localhost:8080/_ds/sdk.js",
    );
    expect(unclaimed.status).toBe(404);
    expect(unclaimed.headers.get("content-type")).toMatch(/text\/html/);

    const bare = await testApi();
    await bare.call("POST", "/v1/sites", bare.ana.token, { name: "my-site" });
    expect((await bare.app.request(`${SITE}/_ds/sdk.js`)).status).toBe(404);
  });
});
