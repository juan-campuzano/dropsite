import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { serve, type ServerType } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createStorageFsAdapter,
  type StorageFs,
} from "@dropsite/adapter-storage-fs";
import {
  createApi,
  createEdgeCheckApp,
  createSiteAuth,
  generateAccessToken,
  hashToken,
  loadConfig,
  type Config,
  type Registry,
} from "@dropsite/server";
import {
  createMemoryAuth,
  createMemoryRegistry,
  type MemoryAuth,
  createMemoryDatabase,
} from "@dropsite/server/testing";

/**
 * Edge criteria (spec/milestone-1/edge.md) against Caddy running the
 * deploy/docker Caddyfile. Either:
 * - EDGE_URL and EDGE_SITES_DIR point at a running Caddy and the folder it
 *   serves (CI runs the caddy:2 image this way), or
 * - CADDY_BIN names a caddy binary, and the test starts it.
 * Caddy must run with DROPSITE_RESERVED_NAMES=medium. Without either, the
 * tests are skipped; the CI edge job sets DROPSITE_REQUIRE_EDGE so they can't be.
 *
 * The tests run the dropsite API and its edge-check endpoint themselves
 * (memory registry, storage-fs on the sites folder), on EDGE_API_PORT
 * (18301) and EDGE_CHECK_PORT (18302); Caddy must point DROPSITE_SERVER and
 * DROPSITE_EDGE_CHECK at them. Sites deployed straight through storage-fs
 * are public unless a test says otherwise.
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

const API_PORT = Number(process.env.EDGE_API_PORT ?? 18301);
const CHECK_PORT = Number(process.env.EDGE_CHECK_PORT ?? 18302);
const AUTH_SECRET = "fedcba9876543210fedcba9876543210-edge";
let config: Config;
let registry: Registry;
let auth: MemoryAuth;
let servers: ServerType[] = [];
const users = {
  ana: { id: "usr_ana", token: generateAccessToken() },
  ben: { id: "usr_ben", token: generateAccessToken() },
};

/** Starts the API and the edge-check endpoint that Caddy talks to. */
async function startServers(): Promise<void> {
  const api = createApi({
    config,
    registry,
    auth,
    database: createMemoryDatabase(),
    storage,
  });
  const check = createEdgeCheckApp({ config, registry, auth });
  servers = await Promise.all(
    [
      [api.fetch, API_PORT],
      [check.fetch, CHECK_PORT],
    ].map(
      ([fetch, port]) =>
        new Promise<ServerType>((resolve) => {
          const server = serve(
            {
              fetch: fetch as (r: Request) => Response | Promise<Response>,
              port: port as number,
              hostname: "0.0.0.0",
            },
            () => resolve(server),
          );
        }),
    ),
  );
}

async function stopServers(): Promise<void> {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          (
            server as unknown as { closeAllConnections?: () => void }
          ).closeAllConnections?.();
        }),
    ),
  );
  servers = [];
}

/** A call to the API through the test's own server (not through Caddy). */
async function apiCall(
  method: string,
  apiPath: string,
  token: string,
  body?: unknown,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${API_PORT}/v1${apiPath}`, {
    method,
    headers: {
      Host: "api.localhost:8080",
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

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
  body?: string,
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
    req.end(body);
  });
}
const host = (name: string) => `${name}.${DOMAIN}:${PORT}`;
const get = (name: string, rawPath: string, headers?: Record<string, string>) =>
  edge("GET", host(name), rawPath, headers);
const text = (r: EdgeResponse) => r.body.toString("utf8");

const sha = (content: string | Buffer) =>
  createHash("sha256").update(content).digest("hex");
let deployCounter = 0;

/**
 * Deploys `files` (path → content) to `site` through storage-fs. The site is
 * public (it gets the `public` marker) unless `visibility` says otherwise.
 */
async function deploy(
  site: string,
  files: Record<string, string | Buffer>,
  visibility: "public" | "private" = "public",
): Promise<void> {
  await storage.setVisibility(site, visibility, "site_1");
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
            DROPSITE_SERVER: `127.0.0.1:${API_PORT}`,
            DROPSITE_EDGE_CHECK: `127.0.0.1:${CHECK_PORT}`,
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
    config = loadConfig({
      DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef-edge",
      DROPSITE_AUTH_SECRET: AUTH_SECRET,
      DROPSITE_API_ORIGIN: "http://api.localhost:8080",
      DROPSITE_APPS_DOMAIN: DOMAIN,
      DROPSITE_RESERVED_NAMES: "medium",
      DROPSITE_EDGE_SESSION_SECONDS: "5",
    });
    registry = createMemoryRegistry();
    auth = createMemoryAuth(config);
    for (const [name, user] of Object.entries(users)) {
      await auth.createUser({
        id: user.id,
        name: name === "ana" ? "Ana" : "Ben",
        email: `${name}@example.com`,
        password: `${name}-password-123`,
        emailVerified: true,
        canPublish: true,
        createdAt: new Date().toISOString(),
      });
      await registry.createAccessToken({
        id: `tok_${name}`,
        userId: user.id,
        tokenHash: hashToken(user.token),
        label: null,
        createdAt: new Date().toISOString(),
      });
    }
    await startServers();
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
    await storage.setVisibility("claimed-site", "public", "site_1");

    platform404 = await get("never-claimed", "/");
  });

  afterAll(async () => {
    caddy?.kill();
    await stopServers();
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

  test("M1-EDGE-008 /_ds/ is reserved: the platform 404 even on a live site (answered by the server in milestone 2)", async () => {
    for (const p of ["/_ds/", "/_ds/nothing"]) {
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
    await stopServers();
    try {
      const api = await edge("GET", "api.localhost:8080", "/healthz");
      expect(api.status).toBeGreaterThanOrEqual(500);
      expect((await get("live-site", "/")).status).toBe(200);
    } finally {
      await startServers();
    }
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
  // ---- Milestone 2: visibility at the edge (spec/milestone-2/edge.md) ----

  const API_HOST = "api.localhost:8080";
  const siteIdOf = async (name: string) => (await registry.getSite(name))!.id;

  /** Claims `name` as Ana through the API, then deploys `files` to it. */
  async function claimAndDeploy(
    name: string,
    visibility: "private" | "signed-in" | "public",
    files: Record<string, string> = {},
  ): Promise<void> {
    const res = await apiCall("POST", "/sites", users.ana.token, {
      name,
      visibility,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    if (Object.keys(files).length > 0)
      await deploy(name, files, visibility === "public" ? "public" : "private");
  }

  async function sessionCookie(
    site: string,
    user: keyof typeof users,
    iatOffset = 0,
  ): Promise<string> {
    const value = createSiteAuth(config).signSession({
      site,
      sid: await siteIdOf(site),
      sub: users[user].id,
      iat: Math.floor(Date.now() / 1000) + iatOffset,
    });
    return `ds_site=${value}`;
  }

  async function inviteBen(site: string): Promise<void> {
    await apiCall("POST", `/sites/${site}/invites`, users.ana.token, {
      email: "ben@example.com",
    });
    await registry.grantConsent(users.ben.id, await siteIdOf(site), {
      now: new Date(),
    });
  }

  const privateFiles = {
    "index.html": "<h1>private</h1>",
    "a.css": "body{color:red}",
    "notes.html": "<h1>notes</h1>",
    "docs/index.html": "<h1>docs</h1>",
  };

  test("M2-EDGE-001 a private site without a session redirects every GET and HEAD to /_ds/login", async () => {
    await claimAndDeploy("edge-private", "private", privateFiles);
    for (const [rawPath, encoded] of [
      ["/", "%2F"],
      ["/a.css", "%2Fa.css"],
      ["/missing.txt", "%2Fmissing.txt"],
      ["/docs?x=1", "%2Fdocs%3Fx%3D1"],
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await edge(method, host("edge-private"), rawPath);
        expect(res.status, `${method} ${rawPath}`).toBe(302);
        expect(res.headers.location).toBe(`/_ds/login?return=${encoded}`);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(text(res)).not.toContain("private</h1>");
      }
    }
  });

  test("M2-EDGE-002 a signed-in site without a session redirects / to /_ds/login?return=%2F", async () => {
    await claimAndDeploy("edge-members", "signed-in", { "index.html": "m" });
    const res = await get("edge-members", "/");
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/_ds/login?return=%2F");
  });

  test("M2-EDGE-003 POST to a private site answers 405 with Allow: GET, HEAD", async () => {
    await claimAndDeploy("edge-post", "private", { "index.html": "x" });
    const res = await edge("POST", host("edge-post"), "/");
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET, HEAD");
  });

  test("M2-EDGE-004 a member's session is served with private cache headers and no Set-Cookie", async () => {
    await claimAndDeploy("edge-member", "private", privateFiles);
    await inviteBen("edge-member");
    const cookie = await sessionCookie("edge-member", "ben");
    const page = await get("edge-member", "/", { cookie });
    expect(page.status).toBe(200);
    expect(text(page)).toBe("<h1>private</h1>");
    expect(page.headers["cache-control"]).toBe("private, no-cache");
    expect(page.headers["set-cookie"]).toBeUndefined();
    const css = await get("edge-member", "/a.css", { cookie });
    expect(css.status).toBe(200);
    expect(css.headers["cache-control"]).toBe("private, max-age=60");
    expect(css.headers["set-cookie"]).toBeUndefined();
    const folder = await get("edge-member", "/docs/", { cookie });
    expect(folder.headers["cache-control"]).toBe("private, no-cache");
  });

  test("M2-EDGE-005 a session for site A does not open private site B", async () => {
    await claimAndDeploy("edge-site-a", "private", { "index.html": "a" });
    await claimAndDeploy("edge-site-b", "private", { "index.html": "b" });
    await inviteBen("edge-site-a");
    await inviteBen("edge-site-b");
    const cookieA = await sessionCookie("edge-site-a", "ben");
    expect((await get("edge-site-a", "/", { cookie: cookieA })).status).toBe(
      200,
    );
    const res = await get("edge-site-b", "/", { cookie: cookieA });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/_ds/login?return=%2F");
  });

  test("M2-EDGE-006 a private site with no live deploy is the platform 404 for its owner", async () => {
    await claimAndDeploy("edge-empty", "private");
    const res = await get("edge-empty", "/", {
      cookie: await sessionCookie("edge-empty", "ana"),
    });
    expect(res.status).toBe(404);
    expect(res.body.equals(platform404.body)).toBe(true);
  });

  test("M2-EDGE-007 with the server stopped a private site answers 503 and a public one is still served", async () => {
    await claimAndDeploy("edge-down", "private", { "index.html": "secret" });
    const cookie = await sessionCookie("edge-down", "ana");
    await stopServers();
    try {
      for (const headers of [{ cookie }, {}] as Record<string, string>[]) {
        const res = await get("edge-down", "/", headers);
        expect(res.status).toBe(503);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
        expect(text(res)).not.toContain("secret");
      }
      expect((await get("live-site", "/")).status).toBe(200);
    } finally {
      await startServers();
    }
  });

  test("M2-EDGE-009 platform routes answer 405 with their Allow header", async () => {
    await claimAndDeploy("edge-routes", "private", { "index.html": "x" });
    const session = await edge("POST", host("edge-routes"), "/_ds/session");
    expect(session.status).toBe(405);
    expect(session.headers.allow).toBe("GET, HEAD");
    const logout = await get("edge-routes", "/_ds/logout");
    expect(logout.status).toBe(405);
    expect(logout.headers.allow).toBe("POST");
  });

  test("M2-EDGE-010 /_ds/login on an unclaimed or reserved name is the platform 404", async () => {
    for (const name of ["never-claimed", "admin"]) {
      const res = await get(name, "/_ds/login");
      expect(res.status, name).toBe(404);
      expect(res.body.equals(platform404.body), name).toBe(true);
    }
  });

  test("M2-EDGE-011 a session cookie with a forged signature is redirected to sign in", async () => {
    await claimAndDeploy("edge-forged", "private", { "index.html": "x" });
    const cookie = await sessionCookie("edge-forged", "ana");
    const forged = cookie.slice(0, -2) + (cookie.endsWith("AA") ? "BB" : "AA");
    const res = await get("edge-forged", "/", { cookie: forged });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/_ds/login?return=%2F");
  });

  test("M2-SESSION-005 a session older than the edge window is redirected; a fresh one is served", async () => {
    await claimAndDeploy("edge-window", "private", { "index.html": "w" });
    await inviteBen("edge-window");
    expect(
      (
        await get("edge-window", "/", {
          cookie: await sessionCookie("edge-window", "ben"),
        })
      ).status,
    ).toBe(200);
    const old = await get("edge-window", "/", {
      cookie: await sessionCookie("edge-window", "ben", -6),
    });
    expect(old.status).toBe(302);
    // The Docker edge also runs the access check: an invite removed in the
    // registry closes the site at once.
    await registry.removeInvite(
      await siteIdOf("edge-window"),
      "ben@example.com",
    );
    const revoked = await get("edge-window", "/", {
      cookie: await sessionCookie("edge-window", "ben"),
    });
    expect(revoked.status).toBe(302);
  });

  test("M2-VIS-006 a public site made private redirects the next visitor to sign in", async () => {
    await claimAndDeploy("edge-closing", "public", { "index.html": "open" });
    expect(text(await get("edge-closing", "/"))).toBe("open");
    const res = await apiCall("PATCH", "/sites/edge-closing", users.ana.token, {
      visibility: "private",
    });
    expect(res.status).toBe(200);
    const after = await get("edge-closing", "/");
    expect(after.status).toBe(302);
    expect(after.headers.location).toBe("/_ds/login?return=%2F");
  });

  test("M2-VIS-007 a private site made public is served without a session", async () => {
    await claimAndDeploy("edge-opening", "private", {
      "index.html": "now open",
    });
    expect((await get("edge-opening", "/")).status).toBe(302);
    const res = await apiCall("PATCH", "/sites/edge-opening", users.ana.token, {
      visibility: "public",
    });
    expect(res.status).toBe(200);
    const after = await get("edge-opening", "/");
    expect(after.status).toBe(200);
    expect(text(after)).toBe("now open");
    expect(after.headers["cache-control"]).toBe("no-cache");
  });

  test("M2-SIGNIN-002 through the edge: an invited user signs in, consents and is served the page", async () => {
    await claimAndDeploy("edge-flow", "private", privateFiles);
    await apiCall("POST", "/sites/edge-flow/invites", users.ana.token, {
      email: "ben@example.com",
    });
    const jar = new Map<string, Map<string, string>>();
    const send = async (
      method: string,
      h: string,
      rawPath: string,
      extra: Record<string, string> = {},
      body?: string,
    ) => {
      const cookies = jar.get(h) ?? new Map<string, string>();
      jar.set(h, cookies);
      const headers: Record<string, string> = { ...extra };
      if (cookies.size > 0)
        headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
      const res = await edge(method, h, rawPath, headers, body);
      const set = res.headers["set-cookie"] ?? [];
      for (const c of Array.isArray(set) ? set : [set]) {
        const [pair] = c.split(";");
        const i = pair!.indexOf("=");
        const name = pair!.slice(0, i);
        const value = pair!.slice(i + 1);
        if (/max-age=0/i.test(c) || value === "") cookies.delete(name);
        else cookies.set(name, value);
      }
      return res;
    };
    const siteHost = host("edge-flow");
    const form = (fields: Record<string, string>) =>
      new URLSearchParams(fields).toString();

    const signIn = await send(
      "POST",
      API_HOST,
      "/login",
      {
        origin: "http://api.localhost:8080",
        "content-type": "application/x-www-form-urlencoded",
      },
      form({
        email: "ben@example.com",
        password: "ben-password-123",
        next: "/",
      }),
    );
    expect(signIn.status).toBe(302);

    const page = await send("GET", siteHost, "/notes.html");
    expect(page.status).toBe(302);
    const login = await send("GET", siteHost, page.headers.location as string);
    expect(login.status).toBe(302);
    const authorizeUrl = new URL(login.headers.location as string);
    const consent = await send(
      "GET",
      API_HOST,
      authorizeUrl.pathname + authorizeUrl.search,
    );
    expect(consent.status).toBe(200);
    expect(text(consent)).toContain("wants to know your name");
    const allow = await send(
      "POST",
      API_HOST,
      "/authorize",
      {
        origin: "http://api.localhost:8080",
        "content-type": "application/x-www-form-urlencoded",
      },
      form({
        ...Object.fromEntries(authorizeUrl.searchParams),
        decision: "allow",
      }),
    );
    expect(allow.status).toBe(302);
    const callback = new URL(allow.headers.location as string);
    expect(callback.host).toBe(siteHost);
    const landed = await send(
      "GET",
      siteHost,
      callback.pathname + callback.search,
    );
    expect(landed.status).toBe(302);
    expect(landed.headers.location).toBe("/notes.html");
    const cookie = (
      Array.isArray(landed.headers["set-cookie"])
        ? landed.headers["set-cookie"]
        : [landed.headers["set-cookie"]]
    ).find((c) => c?.startsWith("ds_site="))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\/(;|$)/);
    expect(cookie).not.toMatch(/Domain=/i);
    const served = await send("GET", siteHost, "/notes.html");
    expect(served.status).toBe(200);
    expect(text(served)).toBe("<h1>notes</h1>");
  });
});
