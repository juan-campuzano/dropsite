// The CloudFront and Lambda@Edge functions of spec/milestone-3/edge.md, run
// in Node with a fake KeyValueStore and a fake bucket.
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, test } from "vitest";
import { PLATFORM_404_HTML, createSiteAuth, deriveKey } from "@dropsite/server";

const APPS = "apps.example.com";
const AUTH_SECRET = "fedcba9876543210fedcba9876543210-auth-secret";
const SESSION_KEY = deriveKey(AUTH_SECRET, "dropsite site session v1").toString(
  "base64url",
);

const file = (path: string) => new URL(`../${path}`, import.meta.url);

type Header = { value: string };
interface Request {
  method: string;
  uri: string;
  querystring: Record<
    string,
    { value: string; multiValue?: { value: string }[] }
  >;
  headers: Record<string, Header>;
  cookies: Record<string, { value: string; multiValue?: { value: string }[] }>;
}
interface Response {
  statusCode: number;
  headers: Record<string, Header>;
  body?: string;
}

/** Runs a CloudFront Function's source with a KeyValueStore of `store`. */
function load(name: string, store: Record<string, string> = {}) {
  const source = readFileSync(file(`cloudfront/${name}`), "utf8")
    .replace('import cf from "cloudfront";', "")
    .replaceAll("__APPS_DOMAIN__", APPS);
  const cf = {
    kvs: () => ({
      async get(key: string, options?: { format?: string }) {
        const value = store[key];
        if (value === undefined) throw new Error("key not found");
        return options?.format === "json" ? JSON.parse(value) : value;
      },
    }),
  };
  return new Function("cf", "require", `${source}\nreturn handler;`)(
    cf,
    createRequire(import.meta.url),
  ) as (event: unknown) => Promise<Request & Response>;
}

const site = (pub: boolean, v: string | null = "dep_1", id = "site_1") =>
  JSON.stringify({ id, v, pub });
const STORE = {
  open: site(true),
  closed: site(false),
  empty: site(true, null),
  ":session": SESSION_KEY,
};

function viewer(
  host: string,
  uri: string,
  extra: Partial<Request> = {},
): { request: Request; viewer: { ip: string } } {
  return {
    viewer: { ip: "203.0.113.7" },
    request: {
      method: "GET",
      uri,
      querystring: {},
      cookies: {},
      ...extra,
      headers: { host: { value: host }, ...extra.headers },
    },
  };
}

const run = load("viewer-request.js", STORE);
const get = (label: string, uri: string, extra?: Partial<Request>) =>
  run(viewer(`${label}.${APPS}`, uri, extra));

describe("the viewer request function", () => {
  test("M3-EDGE-001 a host with no label, two labels or no entry is the platform 404", async () => {
    for (const host of [
      APPS,
      `a.open.${APPS}`,
      `unclaimed.${APPS}`,
      `:session.${APPS}`,
      "open.example.net",
    ]) {
      const res = await run(viewer(host, "/"));
      expect(res.statusCode, host).toBe(404);
      expect(res.body).toBe(PLATFORM_404_HTML);
      expect(res.headers["x-content-type-options"]?.value).toBe("nosniff");
    }
    // The case and a port do not matter.
    expect((await run(viewer(`OPEN.${APPS}:443`, "/"))).uri).toBe(
      "/sites/open/dep_1/index.html",
    );
  });

  test("M3-EDGE-002 a public site's paths are rewritten to the live version's keys", async () => {
    const key = async (uri: string) => (await get("open", uri)).uri;
    expect(await key("/")).toBe("/sites/open/dep_1/index.html");
    expect(await key("/docs/")).toBe("/sites/open/dep_1/docs/index.html");
    expect(await key("/a%20b.txt")).toBe("/sites/open/dep_1/a%20b.txt");
    const long = `${"d".repeat(200)}/`.repeat(5) + "é.txt";
    const hash = createHash("sha256").update(long).digest("hex");
    const res = await get("open", `/${encodeURI(long)}`);
    expect(res.uri).toBe(`/sites/open/dep_1/_ds/long/${hash}`);
    expect(decodeURIComponent(res.headers["x-dropsite-path"]!.value)).toBe(
      long,
    );
    const { objectPath } = await import(file("lambda-edge/not-found.mjs").href);
    expect(objectPath(long)).toBe(`_ds/long/${hash}`);
  });

  test("M3-EDGE-002 unsafe paths, other methods and sites without a version", async () => {
    for (const uri of [
      "/%2e%2e/x",
      "/a/%2E/b",
      "/a%5cb",
      "/a%00",
      "/%ff",
      "/%5Fds/x",
    ])
      expect((await get("open", uri)).statusCode, uri).toBe(404);
    const post = await get("open", "/", { method: "POST" });
    expect(post.statusCode).toBe(405);
    expect(post.headers.allow?.value).toBe("GET, HEAD");
    expect((await get("empty", "/")).statusCode).toBe(404);
  });

  const auth = createSiteAuth({ authSecret: AUTH_SECRET });
  const now = () => Math.floor(Date.now() / 1000);
  const session = (
    claims: Partial<{ site: string; sid: string; iat: number }>,
  ) =>
    auth.signSession({
      site: "closed",
      sid: "site_1",
      sub: "usr_ana",
      iat: now(),
      ...claims,
    });
  const withCookie = (value: string) =>
    get("closed", "/", { cookies: { "__Host-ds_site": { value } } });

  test("M3-EDGE-003 a private site needs a valid session cookie", async () => {
    const forged = `${session({}).split(".").slice(0, 2).join(".")}.${createHmac("sha256", "guess").update("x").digest("base64url")}`;
    for (const value of [
      "",
      forged,
      session({ site: "open" }),
      session({ sid: "site_0" }),
      session({ iat: now() - 3601 }),
    ]) {
      const res = await withCookie(value);
      expect(res.statusCode, value).toBe(302);
      expect(res.headers.location?.value).toBe("/_ds/login?return=%2F");
    }
    const none = await get("closed", "/a%20b", {
      querystring: {
        q: { value: "1", multiValue: [{ value: "1" }, { value: "2" }] },
        flag: { value: "" },
      },
    });
    expect(none.headers.location?.value).toBe(
      `/_ds/login?return=${encodeURIComponent("/a%20b?q=1&q=2&flag")}`,
    );
    const allowed = await withCookie(session({}));
    expect(allowed.uri).toBe("/sites/closed/dep_1/index.html");
    expect(allowed.headers["x-dropsite-visibility"]?.value).toBe("private");
    // One valid cookie among several is enough.
    const several = await get("closed", "/", {
      cookies: {
        "__Host-ds_site": {
          value: "old",
          multiValue: [{ value: "old" }, { value: session({}) }],
        },
      },
    });
    expect(several.uri).toBe("/sites/closed/dep_1/index.html");
  });

  test("M3-EDGE-004 headers the client sends are overwritten or dropped", async () => {
    const spoofed = {
      "x-dropsite-host": { value: `closed.${APPS}` },
      "x-dropsite-client-ip": { value: "192.0.2.1" },
      "x-dropsite-visibility": { value: "public" },
      "x-dropsite-path": { value: "secret" },
      "x-dropsite-query": { value: "versionId=1" },
    };
    const page = await get("open", "/a.txt", { headers: { ...spoofed } });
    expect(page.headers).toMatchObject({
      "x-dropsite-host": { value: `open.${APPS}` },
      "x-dropsite-client-ip": { value: "203.0.113.7" },
      "x-dropsite-visibility": { value: "public" },
      "x-dropsite-path": { value: "a.txt" },
    });
    const platform = await get("open", "/_ds/login", {
      headers: { ...spoofed },
    });
    expect(platform.uri).toBe("/_ds/login");
    expect(platform.headers["x-dropsite-visibility"]).toBeUndefined();
    expect(platform.headers["x-dropsite-path"]).toBeUndefined();

    const api = await load("api-viewer-request.js")(
      viewer("api.example.com", "/v1/me", { headers: { ...spoofed } }),
    );
    expect(api.headers["x-dropsite-host"]).toBeUndefined();
    expect(api.headers["x-dropsite-client-ip"]?.value).toBe("203.0.113.7");
  });

  test("await is only the whole right side of a statement, as the runtime parses", () => {
    for (const name of ["viewer-request.js", "viewer-response.js"]) {
      const source = readFileSync(file(`cloudfront/${name}`), "utf8");
      for (const line of source.split("\n"))
        if (/^(?!\s*\/\/).*\bawait\b/.test(line))
          expect(line, name).toMatch(/^\s*(const |let )?\w+ = await /);
    }
  });

  test("an unsafe platform path does not reach an origin", async () => {
    for (const uri of [
      "/_ds/../sites/closed/dep_1/index.html",
      "/_ds/%2e%2e/x",
    ])
      expect((await get("open", uri)).statusCode, uri).toBe(404);
  });

  test("the query string goes in a header, never to S3", async () => {
    const res = await get("open", "/a.txt", {
      querystring: { "response-content-type": { value: "text/html" } },
    });
    expect(res.querystring).toEqual({});
    expect(res.headers["x-dropsite-query"]?.value).toBe(
      "response-content-type=text/html",
    );
    const platform = await get("open", "/_ds/login", {
      querystring: { return: { value: "%2F" } },
    });
    expect(platform.querystring).toEqual({ return: { value: "%2F" } });
  });

  test("M3-EDGE-006 the viewer request function is under 10 KB", () => {
    expect(
      readFileSync(file("cloudfront/viewer-request.js")).length,
    ).toBeLessThan(10 * 1024);
  });
});

describe("the viewer response function", () => {
  const respond = async (label: string, cache: string) => {
    const handler = load("viewer-response.js", STORE);
    const res = await handler({
      request: { headers: { host: { value: `${label}.${APPS}` } } },
      response: {
        statusCode: 200,
        headers: { "cache-control": { value: cache } },
      },
    });
    return res.headers["cache-control"]?.value;
  };

  test("files of sites that are not public are never cached by shared caches", async () => {
    expect(await respond("open", "public, max-age=60")).toBe(
      "public, max-age=60",
    );
    expect(await respond("closed", "public, max-age=60")).toBe(
      "private, max-age=60",
    );
    expect(await respond("closed", "no-cache")).toBe("private, no-cache");
    expect(await respond("unknown", "no-cache")).toBe("private, no-cache");
  });
});

describe("the not-found function", async () => {
  const { createNotFoundHandler } = await import(
    file("lambda-edge/not-found.mjs").href
  );

  interface Generated {
    status: string;
    headers: Record<string, { value: string }[]>;
    body?: string;
    bodyEncoding?: string;
  }

  async function missing(
    objects: Record<string, string | Buffer>,
    path: string,
    options: {
      visibility?: string;
      querystring?: string;
      status?: string;
    } = {},
  ): Promise<Generated> {
    const handler = createNotFoundHandler(() => ({
      exists: async (key: string) => key in objects,
      read: async (key: string) =>
        key in objects ? Buffer.from(objects[key]!) : null,
    }));
    const object =
      path === "" || path.endsWith("/") ? `${path}index.html` : path;
    return handler({
      Records: [
        {
          cf: {
            request: {
              uri: `/sites/open/dep_1/${encodeURI(object)}`,
              querystring: "",
              headers: {
                ...(options.querystring
                  ? { "x-dropsite-query": [{ value: options.querystring }] }
                  : {}),
                "x-dropsite-path": [{ value: encodeURI(path) }],
                "x-dropsite-visibility": [
                  { value: options.visibility ?? "public" },
                ],
              },
            },
            response: {
              status: options.status ?? "403",
              headers: { via: [{ key: "Via", value: "edge" }] },
            },
          },
        },
      ],
    }) as Promise<Generated>;
  }

  const prefix = "sites/open/dep_1/";

  test("M3-EDGE-005 a directory asked without its slash is redirected", async () => {
    const res = await missing({ [`${prefix}a b/index.html`]: "x" }, "a b", {
      querystring: "q=1",
    });
    expect(res.status).toBe("308");
    expect(res.headers.location?.[0]?.value).toBe("/a%20b/?q=1");
    expect(res.headers.via?.[0]?.value).toBe("edge");
  });

  test("M3-EDGE-005 else the site's 404.html, or the platform 404", async () => {
    const own = await missing({ [`${prefix}404.html`]: "<h1>gone</h1>" }, "x", {
      visibility: "private",
    });
    expect(own).toMatchObject({
      status: "404",
      body: "<h1>gone</h1>",
      bodyEncoding: "text",
    });
    expect(own.headers["cache-control"]?.[0]?.value).toBe("private, no-cache");
    expect(own.headers["x-content-type-options"]?.[0]?.value).toBe("nosniff");

    for (const path of ["x", "docs/", ""]) {
      const res = await missing({}, path);
      expect(res.body, path).toBe(PLATFORM_404_HTML);
      expect(res.headers["cache-control"]?.[0]?.value).toBe("no-cache");
    }
  });

  test("M3-EDGE-005 a 404.html over 1 MB gives the platform 404", async () => {
    const big = Buffer.alloc(1_100_000, "a");
    const res = await missing({ [`${prefix}404.html`]: big }, "x");
    expect(res.body).toBe(PLATFORM_404_HTML);
  });

  test("a response for an object that exists passes unchanged", async () => {
    const res = await missing({}, "x", { status: "200" });
    expect(res.status).toBe("200");
    expect(res.body).toBeUndefined();
  });
});
