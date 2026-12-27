import { beforeAll, expect, test } from "vitest";
import { newUser, uniqueName, type TestUser } from "../src/admin.js";
import { api } from "../src/api.js";
import { claim, deploySite, PUBLIC } from "../src/deploy.js";
import { edge, edgeGet, siteHost, type EdgeResponse } from "../src/edge.js";
import { describeProfile } from "../src/profiles.js";

describeProfile("default", "edge", () => {
  let ana: TestUser;
  let live: string;
  let with404: string;
  let platform404: EdgeResponse;

  beforeAll(async () => {
    ana = newUser("Ana");
    live = uniqueName("edge");
    with404 = uniqueName("e404");
    await deploySite(ana, live, {
      "index.html": "<h1>live</h1>",
      "app.js": "console.log(1)",
      "css/site.css": "body{}",
      "docs/index.html": "<h1>docs</h1>",
      "empty/.keep": "",
    });
    await deploySite(ana, with404, {
      "index.html": "home",
      "404.html": "<h1>custom</h1>",
    });
    platform404 = await edgeGet(uniqueName("never"), "/");
  });

  test("M1-EDGE-001 / serves index.html as text/html; charset=utf-8", async () => {
    const res = await edgeGet(live, "/");
    expect(res.status).toBe(200);
    expect(res.text).toBe("<h1>live</h1>");
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
  });

  test("M1-EDGE-002 /docs/ serves docs/index.html; /docs?x=1 answers 308 to /docs/?x=1", async () => {
    expect((await edgeGet(live, "/docs/")).text).toBe("<h1>docs</h1>");
    const res = await edgeGet(live, "/docs?x=1");
    expect(res.status).toBe(308);
    expect(res.headers.location).toBe("/docs/?x=1");
  });

  test("M1-EDGE-003 a missing file without 404.html is the platform 404", async () => {
    const res = await edgeGet(live, "/missing.html");
    expect(res.status).toBe(404);
    expect(res.body.equals(platform404.body)).toBe(true);
  });

  test("M1-EDGE-004 a missing file with 404.html serves it with status 404", async () => {
    const res = await edgeGet(with404, "/nope");
    expect(res.status).toBe(404);
    expect(res.text).toBe("<h1>custom</h1>");
  });

  test("M1-EDGE-005 reserved, invalid, unclaimed, undeployed and deleted names get identical 404s", async () => {
    const claimed = uniqueName("claimed");
    await claim(ana, claimed, PUBLIC);
    const deleted = uniqueName("deleted");
    await deploySite(ana, deleted, { "index.html": "x" });
    await api("DELETE", `/sites/${deleted}`, { token: ana.token });
    for (const name of [
      "admin",
      "medium",
      "a--b",
      uniqueName("unclaimed"),
      claimed,
      deleted,
    ]) {
      const res = await edgeGet(name, "/");
      expect(res.status, name).toBe(404);
      expect(res.body.equals(platform404.body), name).toBe(true);
    }
  });

  test("M1-EDGE-006 x.<site>.<apps-domain> answers 404 with no file of the site", async () => {
    const res = await edge("GET", `x.${siteHost(live)}`, "/");
    expect(res.status).toBe(404);
    expect(res.text).not.toContain("live");
  });

  test("M1-EDGE-007 traversal attempts answer 404 and never leak files", async () => {
    for (const p of [
      "/%2e%2e/%2e%2e/etc/passwd",
      "/..%2f..%2fetc/passwd",
      "/a/%2e%2e/index.html",
      "/index%00.html",
    ]) {
      const res = await edgeGet(live, p);
      expect(res.status, p).toBe(404);
      expect(res.text).not.toContain("root:");
      expect(res.text).not.toContain("<h1>live</h1>");
    }
  });

  test("M1-EDGE-008 /_ds/ and an unlisted /_ds/ path are the platform 404", async () => {
    for (const p of ["/_ds/", "/_ds/nothing"]) {
      const res = await edgeGet(live, p);
      expect(res.status).toBe(404);
      expect(res.body.equals(platform404.body)).toBe(true);
    }
  });

  test("M1-EDGE-009 POST, PUT and DELETE answer 405 with Allow: GET, HEAD", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await edge(method, siteHost(live), "/");
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("GET, HEAD");
    }
  });

  test("M1-EDGE-010 HEAD has the status and headers of GET and no body", async () => {
    const g = await edgeGet(live, "/");
    const h = await edge("HEAD", siteHost(live), "/");
    expect(h.status).toBe(g.status);
    expect(h.body.length).toBe(0);
    // Without what differs on every request, the CDN's own headers included.
    const stable = (headers: typeof g.headers) =>
      Object.fromEntries(
        Object.entries(headers).filter(
          ([name]) => !/^(date|age|via|x-cache|x-amz-cf-.*)$/.test(name),
        ),
      );
    expect(stable(h.headers)).toEqual(stable(g.headers));
  });

  test("M1-EDGE-011 Content-Type follows the table; unknown extensions are application/octet-stream", async () => {
    const table: Record<string, string> = {
      "a.html": "text/html; charset=utf-8",
      "a.css": "text/css; charset=utf-8",
      "a.js": "text/javascript; charset=utf-8",
      "a.json": "application/json",
      "a.txt": "text/plain; charset=utf-8",
      "a.xml": "application/xml",
      "a.svg": "image/svg+xml",
      "a.png": "image/png",
      "a.jpg": "image/jpeg",
      "a.gif": "image/gif",
      "a.webp": "image/webp",
      "a.avif": "image/avif",
      "a.ico": "image/x-icon",
      "a.woff2": "font/woff2",
      "a.wasm": "application/wasm",
      "a.pdf": "application/pdf",
      "a.mp4": "video/mp4",
      "a.webm": "video/webm",
      "a.weird": "application/octet-stream",
    };
    const site = uniqueName("types");
    await deploySite(
      ana,
      site,
      Object.fromEntries(
        Object.keys(table).map((f) => [f, `<html>${f}</html>`]),
      ),
    );
    for (const [file, type] of Object.entries(table)) {
      expect(
        (await edgeGet(site, `/${file}`)).headers["content-type"],
        file,
      ).toBe(type);
    }
  });

  test("M1-EDGE-012 200, 308, 404 and 405 responses have nosniff and Referrer-Policy and no Set-Cookie", async () => {
    const responses = [
      await edgeGet(live, "/"),
      await edgeGet(live, "/docs"),
      await edgeGet(live, "/nope"),
      await edge("POST", siteHost(live), "/"),
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 308, 404, 405]);
    for (const res of responses) {
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["referrer-policy"]).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
  });

  test("M1-EDGE-013 HTML is no-cache; CSS is public, max-age=60", async () => {
    expect((await edgeGet(live, "/")).headers["cache-control"]).toBe(
      "no-cache",
    );
    expect(
      (await edgeGet(live, "/css/site.css")).headers["cache-control"],
    ).toBe("public, max-age=60");
  });

  test("M1-EDGE-014 If-None-Match answers 304 until a deploy changes the file", async () => {
    const site = uniqueName("etag");
    await deploySite(ana, site, { "s.css": "a{color:red}" });
    const etag = (await edgeGet(site, "/s.css")).headers.etag as string;
    expect(
      (await edgeGet(site, "/s.css", { "if-none-match": etag })).status,
    ).toBe(304);
    await deploySite(ana, site, { "s.css": "a{color:blu}" });
    const after = await edgeGet(site, "/s.css", { "if-none-match": etag });
    expect(after.status).toBe(200);
    expect(after.text).toBe("a{color:blu}");
  });

  test("M1-EDGE-015 an upper-case Host is served as the lower-case site", async () => {
    const res = await edge("GET", siteHost(live).toUpperCase(), "/");
    expect(res.status).toBe(200);
    expect(res.text).toBe("<h1>live</h1>");
  });

  test("M1-EDGE-017 a folder without index.html is not found, with no listing", async () => {
    const res = await edgeGet(live, "/empty/");
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(".keep");
  });

  test("M2-EDGE-008 a private site serves /_ds/sdk.js without a session", async () => {
    const site = uniqueName("sdkjs");
    expect((await claim(ana, site)).status).toBe(201);
    const res = await edgeGet(site, "/_ds/sdk.js");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("public, max-age=300");
    expect(res.headers.etag).toBeTruthy();
    expect(res.text).toContain("dropsite");
  });
});
