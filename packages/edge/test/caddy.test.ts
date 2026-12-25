import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createStorageFsAdapter,
  type StorageFs,
} from "@dropsite/adapter-storage-fs";

/**
 * Edge criteria (spec/milestone-1/edge.md) against Caddy running the
 * deploy/docker Caddyfile. Either:
 * - EDGE_URL and EDGE_SITES_DIR point at a running Caddy and the folder it
 *   serves (CI runs the caddy:2 image this way), or
 * - CADDY_BIN names a caddy binary, and the test starts it.
 * Caddy must run with DROPSITE_RESERVED_NAMES=medium. Without either, the
 * tests are skipped; the CI edge job sets DROPSITE_REQUIRE_EDGE so they can't be.
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const DOMAIN = "apps.localhost";
const PORT = 8080;

if (
  !process.env.EDGE_URL &&
  !process.env.CADDY_BIN &&
  process.env.DROPSITE_REQUIRE_EDGE
) {
  throw new Error(
    "Set EDGE_URL and EDGE_SITES_DIR (or CADDY_BIN) to run the edge tests.",
  );
}
const enabled = Boolean(process.env.EDGE_URL || process.env.CADDY_BIN);

let edgeUrl: URL;
let sitesDir: string;
let caddy: ChildProcess | undefined;
let storage: StorageFs;

interface EdgeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function edge(
  method: string,
  host: string,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<EdgeResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: edgeUrl.hostname,
        port: edgeUrl.port,
        method,
        path: rawPath,
        headers: { ...headers, host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}
const host = (name: string) => `${name}.${DOMAIN}:${PORT}`;
const get = (name: string, rawPath: string, headers?: Record<string, string>) =>
  edge("GET", host(name), rawPath, headers);
const text = (r: EdgeResponse) => r.body.toString("utf8");

const sha = (content: string | Buffer) =>
  createHash("sha256").update(content).digest("hex");
let deployCounter = 0;

/** Deploys `files` (path → content) to `site` through storage-fs. */
async function deploy(
  site: string,
  files: Record<string, string | Buffer>,
): Promise<void> {
  const deployId = `dep_edge_${++deployCounter}`;
  const live = new Set((await storage.listLiveFiles(site)).map((f) => f.hash));
  const manifest = Object.entries(files).map(([p, content]) => ({
    path: p,
    hash: sha(content),
    size: Buffer.byteLength(content),
    content,
  }));
  for (const f of manifest) {
    if (live.has(f.hash)) continue;
    const signed = await storage.signUpload(site, deployId, f, {
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const token = signed.url.split("/uploads/")[1]!;
    await storage.acceptUpload(
      token,
      new Response(new Uint8Array(Buffer.from(f.content))).body!,
      async () => true,
    );
  }
  await storage.activate(
    site,
    deployId,
    manifest.map(({ path: p, hash, size }) => ({ path: p, hash, size })),
  );
}

async function waitForEdge(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      await edge("GET", host("warm-up"), "/");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("Caddy did not start");
}

describe.skipIf(!enabled)("edge (Caddy)", () => {
  let platform404: EdgeResponse;

  beforeAll(async () => {
    if (process.env.EDGE_URL) {
      edgeUrl = new URL(process.env.EDGE_URL);
      sitesDir = process.env.EDGE_SITES_DIR ?? "/srv/sites";
    } else {
      sitesDir = await fs.mkdtemp(path.join(tmpdir(), "dropsite-edge-"));
      edgeUrl = new URL("http://127.0.0.1:18090");
      caddy = spawn(
        "sh",
        [path.join(repoRoot, "deploy/docker/caddy-entrypoint.sh")],
        {
          env: {
            ...process.env,
            PATH: `${path.dirname(process.env.CADDY_BIN!)}:${process.env.PATH}`,
            CADDYFILE: path.join(repoRoot, "deploy/docker/Caddyfile"),
            DROPSITE_LISTEN: ":18090",
            DROPSITE_SITES_DIR: sitesDir,
            DROPSITE_APPS_DOMAIN: DOMAIN,
            DROPSITE_API_ORIGIN: "http://api.localhost:8080",
            DROPSITE_SERVER: "127.0.0.1:9", // nothing listens: the API is "stopped"
            DROPSITE_RESERVED_NAMES: "medium",
          },
          stdio: "ignore",
        },
      );
    }
    storage = createStorageFsAdapter({
      root: sitesDir,
      uploadSecret: "0123456789abcdef0123456789abcdef-edge",
      apiBaseUrl: "http://api.localhost:8080/v1",
      gcDelayMs: 0,
    });
    await waitForEdge();

    await deploy("live-site", {
      "index.html": "<h1>live</h1>",
      "app.js": "console.log('live')",
      "css/site.css": "body{}",
      "docs/index.html": "<h1>docs</h1>",
      "empty/.keep": "",
      ".well-known/security.txt": "Contact: mailto:x@example.com",
      "docs/español.html": "hola",
      "_dsx/a.txt": "not reserved",
      "zero.bin": "",
    });
    await deploy("with-404", {
      "index.html": "home",
      "404.html": "<h1>custom 404</h1>",
    });
    await deploy("no-index", { "about.html": "about" });
    // Files exist on disk for these names, but the edge must still answer 404.
    await deploy("admin", { "index.html": "reserved built-in" });
    await deploy("medium", { "index.html": "reserved by the operator" });
    await deploy("gone-site", { "index.html": "deleted" });
    await storage.removeSite("gone-site");
    await fs.mkdir(path.join(sitesDir, "claimed-site"), { recursive: true });

    platform404 = await get("never-claimed", "/");
  });

  afterAll(async () => {
    caddy?.kill();
    if (!process.env.EDGE_URL)
      await fs.rm(sitesDir, { recursive: true, force: true });
  });

  test("M1-EDGE-001 / serves index.html as text/html; charset=utf-8", async () => {
    const res = await get("live-site", "/");
    expect(res.status).toBe(200);
    expect(text(res)).toBe("<h1>live</h1>");
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
  });

  test("M1-EDGE-002 /docs/ serves docs/index.html; /docs?x=1 redirects with 308 to /docs/?x=1", async () => {
    const folder = await get("live-site", "/docs/");
    expect(folder.status).toBe(200);
    expect(text(folder)).toBe("<h1>docs</h1>");
    const redirect = await get("live-site", "/docs?x=1");
    expect(redirect.status).toBe(308);
    expect(redirect.headers.location).toBe("/docs/?x=1");
    const plain = await get("live-site", "/docs");
    expect(plain.status).toBe(308);
    expect(plain.headers.location).toBe("/docs/");
  });

  test("M1-EDGE-003 a missing file on a site without 404.html is the platform 404", async () => {
    const res = await get("live-site", "/missing.html");
    expect(res.status).toBe(404);
    expect(res.body.equals(platform404.body)).toBe(true);
  });

  test("M1-EDGE-004 a missing file on a site with 404.html serves it with status 404", async () => {
    const res = await get("with-404", "/nope");
    expect(res.status).toBe(404);
    expect(text(res)).toBe("<h1>custom 404</h1>");
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
  });

  test("M1-EDGE-005 reserved, invalid, unclaimed, undeployed and deleted names get byte-identical 404s", async () => {
    expect(platform404.status).toBe(404);
    expect(platform404.headers["content-type"]).toBe(
      "text/html; charset=utf-8",
    );
    expect(platform404.headers["cache-control"]).toBe("no-cache");
    for (const name of [
      "admin",
      "medium",
      "bad--name",
      "ab",
      "never-claimed",
      "claimed-site",
      "gone-site",
    ]) {
      const res = await get(name, "/");
      expect(res.status, name).toBe(404);
      expect(res.body.equals(platform404.body), name).toBe(true);
    }
  });

  test("M1-EDGE-006 two labels in front of the apps domain are not a site", async () => {
    const res = await edge("GET", `x.live-site.${DOMAIN}:${PORT}`, "/");
    expect(res.status).toBe(404);
    expect(text(res)).not.toContain("live");
    expect(res.body.equals(platform404.body)).toBe(true);
  });

  test("M1-EDGE-007 traversal attempts answer 404 and never leak files", async () => {
    for (const p of [
      "/%2e%2e/%2e%2e/etc/passwd",
      "/..%2f..%2fetc/passwd",
      "/a/%2e%2e/index.html",
      "/index%00.html",
      "/./index.html",
      "/docs/../index.html",
      "/a%5cb",
      "/%ff",
    ]) {
      const res = await get("live-site", p);
      expect(res.status, p).toBe(404);
      expect(text(res), p).not.toContain("root:");
      expect(text(res), p).not.toContain("<h1>live</h1>");
    }
  });

  test("M1-EDGE-008 /_ds/ is reserved: the platform 404 even on a live site", async () => {
    for (const p of ["/_ds/", "/_ds/callback"]) {
      const res = await get("live-site", p);
      expect(res.status).toBe(404);
      expect(res.body.equals(platform404.body)).toBe(true);
    }
    expect(text(await get("live-site", "/_dsx/a.txt"))).toBe("not reserved");
  });

  test("M1-EDGE-009 POST, PUT and DELETE answer 405 with Allow: GET, HEAD", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await edge(method, host("live-site"), "/");
      expect(res.status, method).toBe(405);
      expect(res.headers.allow).toBe("GET, HEAD");
    }
  });

  test("M1-EDGE-010 HEAD has the status and headers of GET and no body", async () => {
    const g = await get("live-site", "/");
    const h = await edge("HEAD", host("live-site"), "/");
    expect(h.status).toBe(g.status);
    expect(h.body.length).toBe(0);
    const comparable = (r: EdgeResponse) => {
      const { date: _date, ...rest } = r.headers;
      return rest;
    };
    expect(comparable(h)).toEqual(comparable(g));
  });

  test("M1-EDGE-011 Content-Type follows the table; unknown extensions are application/octet-stream", async () => {
    const table: Record<string, string> = {
      "a.html": "text/html; charset=utf-8",
      "a.HTM": "text/html; charset=utf-8",
      "a.css": "text/css; charset=utf-8",
      "a.js": "text/javascript; charset=utf-8",
      "a.mjs": "text/javascript; charset=utf-8",
      "a.json": "application/json",
      "a.map": "application/json",
      "a.txt": "text/plain; charset=utf-8",
      "a.xml": "application/xml",
      "a.svg": "image/svg+xml",
      "a.png": "image/png",
      "a.jpg": "image/jpeg",
      "a.JPEG": "image/jpeg",
      "a.gif": "image/gif",
      "a.webp": "image/webp",
      "a.avif": "image/avif",
      "a.ico": "image/x-icon",
      "a.woff2": "font/woff2",
      "a.wasm": "application/wasm",
      "a.pdf": "application/pdf",
      "a.mp4": "video/mp4",
      "a.webm": "video/webm",
      "a.unknownext": "application/octet-stream",
      noext: "application/octet-stream",
    };
    // Content that would sniff as HTML, to prove the table wins over sniffing.
    await deploy(
      "types-site",
      Object.fromEntries(
        Object.keys(table).map((f) => [f, `<html>${f}</html>`]),
      ),
    );
    for (const [file, type] of Object.entries(table)) {
      const res = await get("types-site", `/${file}`);
      expect(res.status, file).toBe(200);
      expect(res.headers["content-type"], file).toBe(type);
    }
  });

  test("M1-EDGE-012 every edge response has nosniff and Referrer-Policy, and no Set-Cookie", async () => {
    const responses = [
      await get("live-site", "/"),
      await get("live-site", "/docs"),
      await get("live-site", "/missing"),
      await get("never-claimed", "/"),
      await edge("POST", host("live-site"), "/"),
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 308, 404, 404, 405]);
    for (const res of responses) {
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["referrer-policy"]).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
  });

  test("M1-EDGE-013 HTML is no-cache; CSS is public, max-age=60", async () => {
    expect((await get("live-site", "/")).headers["cache-control"]).toBe(
      "no-cache",
    );
    expect(
      (await get("live-site", "/css/site.css")).headers["cache-control"],
    ).toBe("public, max-age=60");
  });

  test("M1-EDGE-014 a matching If-None-Match answers 304 until a deploy changes the file", async () => {
    await deploy("etag-site", { "page.css": "a{color:red}" });
    const first = await get("etag-site", "/page.css");
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();
    expect(
      (await get("etag-site", "/page.css", { "if-none-match": etag })).status,
    ).toBe(304);
    await new Promise((r) => setTimeout(r, 20));
    await deploy("etag-site", { "page.css": "a{color:blu}" });
    const after = await get("etag-site", "/page.css", {
      "if-none-match": etag,
    });
    expect(after.status).toBe(200);
    expect(text(after)).toBe("a{color:blu}");
  });

  test("M1-EDGE-015 the host is matched case-insensitively", async () => {
    const res = await edge("GET", "LIVE-SITE.APPS.LOCALHOST:8080", "/");
    expect(res.status).toBe(200);
    expect(text(res)).toBe("<h1>live</h1>");
  });

  test("M1-EDGE-016 sites are served while the API is unreachable", async () => {
    const api = await edge("GET", "api.localhost:8080", "/healthz");
    expect(api.status).toBeGreaterThanOrEqual(500);
    expect((await get("live-site", "/")).status).toBe(200);
  });

  test("M1-EDGE-017 a folder without index.html is not found, with no listing", async () => {
    const res = await get("live-site", "/empty/");
    expect(res.status).toBe(404);
    expect(text(res)).not.toContain(".keep");
    const noIndex = await get("no-index", "/");
    expect(noIndex.status).toBe(404);
    expect(text(noIndex)).not.toContain("about.html");
  });

  test("M1-PATH-002 unusual paths are served at the same, percent-encoded path", async () => {
    expect(text(await get("live-site", "/.well-known/security.txt"))).toContain(
      "Contact",
    );
    expect(text(await get("live-site", "/docs/espa%C3%B1ol.html"))).toBe(
      "hola",
    );
  });

  test("M1-UPLOAD-008 a zero-byte file is served with Content-Length: 0", async () => {
    const res = await get("live-site", "/zero.bin");
    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe("0");
  });

  test("M1-OWN-003 after a site is removed the next request gets the platform 404", async () => {
    await deploy("soon-gone", { "index.html": "bye" });
    expect((await get("soon-gone", "/")).status).toBe(200);
    await storage.removeSite("soon-gone");
    const res = await get("soon-gone", "/");
    expect(res.status).toBe(404);
    expect(res.body.equals(platform404.body)).toBe(true);
  });
});
