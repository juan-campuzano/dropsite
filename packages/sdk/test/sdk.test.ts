import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vitest";
import {
  createApi,
  createSiteAuth,
  generateAccessToken,
  hashToken,
  loadConfig,
  type Config,
  type Registry,
} from "@dropsite/server";
import {
  createMemoryAuth,
  createMemoryDatabase,
  createMemoryRegistry,
  createMemoryStorage,
} from "@dropsite/server/testing";
import { createDropsite, DropsiteError } from "../src/index.js";

/**
 * The SDK against the real API in memory, with a fake page: `fetch` goes to
 * the app with the site's cookies, as a browser on the site origin would.
 * The same criteria run in Chromium in the conformance suite.
 */
const SITE = "http://my-site.apps.localhost:8080";

function testClock(start = new Date("2027-01-10T15:00:00.000Z")) {
  let now = start.getTime();
  const clock = () => new Date(now);
  clock.advance = (seconds: number) => {
    now += seconds * 1000;
  };
  return clock;
}

interface Page {
  sdk: ReturnType<typeof createDropsite>;
  requests: Array<{ method: string; url: string; auth: string | null }>;
  assigned: string[];
  cookies: Map<string, string>;
  /** Answers the next matching request with this status instead of sending it. */
  failNext: (
    match: (method: string, url: string) => boolean,
    status: number,
  ) => void;
}

describe("@dropsite/sdk (spec/milestone-2/sdk.md)", () => {
  let config: Config;
  let registry: Registry;
  let clock: ReturnType<typeof testClock>;
  let app: ReturnType<typeof createApi>;
  let anaToken: string;
  let siteId: string;

  async function setup(env: Record<string, string> = {}) {
    clock = testClock();
    config = loadConfig({
      DROPSITE_UPLOAD_SECRET: "0123456789abcdef0123456789abcdef-sdk",
      DROPSITE_AUTH_SECRET: "fedcba9876543210fedcba9876543210-sdk",
      ...env,
    });
    registry = createMemoryRegistry();
    const auth = createMemoryAuth(config);
    for (const [id, name] of [
      ["usr_ana", "Ana"],
      ["usr_ben", "Ben"],
    ]) {
      await auth.createUser({
        id: id!,
        name: name!,
        email: `${name!.toLowerCase()}@example.com`,
        password: `${name!.toLowerCase()}-password-123`,
        emailVerified: true,
        canPublish: true,
        createdAt: clock().toISOString(),
      });
    }
    anaToken = generateAccessToken();
    await registry.createAccessToken({
      id: "tok_ana",
      userId: "usr_ana",
      tokenHash: hashToken(anaToken),
      label: null,
      createdAt: clock().toISOString(),
    });
    app = createApi({
      config,
      registry,
      auth,
      database: createMemoryDatabase(),
      storage: createMemoryStorage({ apiBaseUrl: config.apiBaseUrl, clock }),
      clock,
      // A model that repeats the last message, a word at a time.
      ai: {
        async *chat(messages) {
          const last = messages.at(-1)!.content;
          for (const word of last.split(" ")) {
            if (word === "boom") throw new Error("broke");
            yield { type: "delta", text: `${word} ` };
          }
          yield {
            type: "end",
            finishReason: "stop",
            usage: { inputTokens: 3, outputTokens: 2 },
          };
        },
      },
    });
    await call("POST", "/v1/sites", { name: "my-site" });
    await call("POST", "/v1/sites/my-site/invites", {
      email: "ben@example.com",
    });
    siteId = (await registry.getSite("my-site"))!.id;
    await registry.grantConsent("usr_ben", siteId, { now: clock() });
  }

  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${anaToken}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  /** A page on the site, signed in as `userId` when given. */
  function page(userId?: string): Page {
    const cookies = new Map<string, string>();
    if (userId) {
      cookies.set(
        "ds_site",
        createSiteAuth(config).signSession({
          site: "my-site",
          sid: siteId,
          sub: userId,
          iat: Math.floor(clock().getTime() / 1000),
        }),
      );
    }
    const requests: Page["requests"] = [];
    const failures: Array<{
      match: (method: string, url: string) => boolean;
      status: number;
    }> = [];
    const assigned: string[] = [];
    const fetchImpl = async (
      input: RequestInfo | URL,
      init: RequestInit = {},
    ) => {
      const url = new URL(String(input), SITE);
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      requests.push({
        method,
        url: url.toString(),
        auth: headers.get("authorization"),
      });
      const failure = failures.findIndex((f) =>
        f.match(method, url.toString()),
      );
      if (failure >= 0) {
        const [{ status }] = failures.splice(failure, 1);
        return new Response(
          JSON.stringify({
            error: {
              code: "unavailable",
              message: "Try again.",
              requestId: "req_x",
            },
          }),
          { status, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        url.origin === SITE &&
        init.credentials !== "omit" &&
        cookies.size > 0
      )
        headers.set(
          "Cookie",
          [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        );
      if (url.origin !== SITE || method !== "GET") headers.set("Origin", SITE);
      const res = await app.request(url.toString(), {
        method,
        headers,
        body: init.body as BodyInit | undefined,
      });
      if (url.origin === SITE) {
        for (const c of res.headers.getSetCookie()) {
          const [pair] = c.split(";");
          const [name, value] = [
            pair!.slice(0, pair!.indexOf("=")),
            pair!.slice(pair!.indexOf("=") + 1),
          ];
          if (/max-age=0/i.test(c) || value === "") cookies.delete(name);
          else cookies.set(name, value);
        }
      }
      return res;
    };
    const sdk = createDropsite({
      fetch: fetchImpl as typeof fetch,
      location: {
        pathname: "/page.html",
        search: "?x=1",
        assign: (url: string) => {
          assigned.push(url);
        },
      },
      crypto: globalThis.crypto,
      now: () => clock().getTime(),
      sleep: async () => {},
    });
    return {
      sdk,
      requests,
      assigned,
      cookies,
      failNext: (match, status) => failures.push({ match, status }),
    };
  }

  describe("with default settings", () => {
    beforeEach(async () => {
      await setup();
    });

    test("M2-SDK-001 auth.user() is null for a visitor who is not signed in", async () => {
      await call("PATCH", "/v1/sites/my-site", { visibility: "public" });
      expect(await page().sdk.auth.user()).toBeNull();
    });

    test("M2-SDK-002 auth.user() is the signed-in user", async () => {
      expect(await page("usr_ben").sdk.auth.user()).toEqual({
        id: "usr_ben",
        name: "Ben",
        email: "ben@example.com",
        image: null,
      });
    });

    test("M2-SDK-003 auth.signIn() goes to /_ds/login with the current path and query", async () => {
      const p = page();
      void p.sdk.auth.signIn();
      expect(p.assigned).toEqual(["/_ds/login?return=%2Fpage.html%3Fx%3D1"]);
      void p.sdk.auth.signIn({ returnTo: "/notes/" });
      expect(p.assigned[1]).toBe("/_ds/login?return=%2Fnotes%2F");
    });

    test("M2-SDK-004 after auth.signOut() resolves, auth.user() is null", async () => {
      const p = page("usr_ben");
      expect(await p.sdk.auth.user()).not.toBeNull();
      await p.sdk.auth.signOut();
      expect(p.cookies.has("ds_site")).toBe(false);
      expect(await p.sdk.auth.user()).toBeNull();
    });

    test("M2-SDK-005 a collection creates, gets, lists, updates and deletes", async () => {
      const notes = page("usr_ben").sdk.db.collection<{
        text: string;
        n?: number;
      }>("notes");
      const doc = await notes.create({ text: "hi" });
      expect(doc).toMatchObject({
        collection: "notes",
        data: { text: "hi" },
        visibility: "site",
        ownerId: "usr_ben",
      });
      expect(await notes.get(doc.id)).toEqual(doc);
      expect((await notes.list()).documents.map((d) => d.id)).toEqual([doc.id]);
      clock.advance(1);
      const updated = await notes.update(doc.id, { n: 2 });
      expect(updated.data).toEqual({ text: "hi", n: 2 });
      expect(await notes.delete(doc.id)).toBeUndefined();
      expect(await notes.get(doc.id)).toBeNull();
      const own = await notes.create({ text: "mine" }, { visibility: "owner" });
      expect(own.visibility).toBe("owner");
      expect(
        (await notes.list({ owner: "me", limit: 1, order: "asc" })).documents,
      ).toHaveLength(1);
    });

    test("M2-SDK-006 an invalid collection name throws at once, without a request", async () => {
      const p = page("usr_ben");
      expect(() => p.sdk.db.collection("Bad Name")).toThrow(DropsiteError);
      try {
        p.sdk.db.collection("Bad Name");
      } catch (error) {
        expect((error as DropsiteError).code).toBe("invalid_collection_name");
      }
      expect(p.requests).toEqual([]);
    });

    test("M2-SDK-007 an anonymous create on a public site rejects with unauthenticated and 401", async () => {
      await call("PATCH", "/v1/sites/my-site", { visibility: "public" });
      const p = page();
      const error = await p.sdk.db
        .collection("notes")
        .create({ x: 1 })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DropsiteError);
      expect(error).toMatchObject({ code: "unauthenticated", status: 401 });
      const list = p.requests.filter((r) => r.url.includes("/documents"));
      expect(list.every((r) => r.auth === null)).toBe(true);
    });

    test("M2-SDK-008 an API error keeps its code, status, message, details and requestId", async () => {
      const error = (await page("usr_ben")
        .sdk.db.collection("notes")
        .create({ s: "x".repeat(262_200) })
        .catch((e: unknown) => e)) as DropsiteError;
      expect(error).toBeInstanceOf(DropsiteError);
      expect(error.code).toBe("document_too_large");
      expect(error.status).toBe(413);
      expect(error.message).toMatch(/262144/);
      expect(error.details).toMatchObject({ max: 262144 });
      expect(error.requestId).toMatch(/^req_/);
    });

    test("M2-SDK-010 files.upload resolves to a ready file whose url serves the bytes; too large files fail without the API", async () => {
      const p = page("usr_ben");
      const bytes = new Uint8Array(200 * 1024).map((_, i) => i % 251);
      const file = new File([bytes], "pic.png", { type: "image/png" });
      const ready = await p.sdk.files.upload(file);
      expect(ready.status).toBe("ready");
      expect(ready.sha256).toBe(
        createHash("sha256").update(bytes).digest("hex"),
      );
      const served = await app.request(ready.url!, {
        headers: { Cookie: `ds_site=${p.cookies.get("ds_site")}` },
      });
      expect(served.status).toBe(200);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
      expect(await p.sdk.files.get(ready.id)).toMatchObject({ id: ready.id });
      expect((await p.sdk.files.list({ owner: "me" })).files).toHaveLength(1);

      const before = p.requests.length;
      const big = new Blob([new Uint8Array(10_485_761)]);
      const error = (await p.sdk.files
        .upload(big)
        .catch((e: unknown) => e)) as DropsiteError;
      expect(error.code).toBe("file_too_large");
      expect(
        p.requests.slice(before).filter((r) => r.url.includes("/files")),
      ).toEqual([]);

      await p.sdk.files.delete(ready.id);
      expect(await p.sdk.files.get(ready.id)).toBeNull();
    });

    test("M2-SDK-011 a list survives one 503; a create does not retry", async () => {
      const p = page("usr_ben");
      const notes = p.sdk.db.collection("notes");
      await notes.create({ first: 1 });
      p.failNext((m, url) => m === "GET" && url.includes("/documents"), 503);
      expect((await notes.list()).documents).toHaveLength(1);

      p.failNext((m, url) => m === "POST" && url.includes("/documents"), 503);
      const error = (await notes
        .create({ second: 1 })
        .catch((e: unknown) => e)) as DropsiteError;
      expect(error.status).toBe(503);
      const creates = p.requests.filter(
        (r) => r.method === "POST" && r.url.includes("/documents"),
      );
      expect(creates).toHaveLength(2); // the first create, and the failed one only
      expect((await notes.list()).documents).toHaveLength(1);
    });

    test("a 429 rejects at once with retryAfter", async () => {
      await setup({ DROPSITE_RATE_WRITES_PER_MINUTE: "1" });
      const notes = page("usr_ben").sdk.db.collection("notes");
      await notes.create({ a: 1 });
      const error = (await notes
        .create({ a: 2 })
        .catch((e: unknown) => e)) as DropsiteError;
      expect(error.code).toBe("rate_limited");
      expect(error.retryAfter).toBeGreaterThan(0);
    });

    test("concurrent calls share one session fetch", async () => {
      const p = page("usr_ben");
      await Promise.all([
        p.sdk.auth.user(),
        p.sdk.db.collection("notes").list(),
        p.sdk.files.list(),
      ]);
      expect(
        p.requests.filter((r) => r.url.endsWith("/_ds/session")),
      ).toHaveLength(1);
    });
  });

  test("M2-SDK-009 a token near its expiry is replaced before the next call", async () => {
    await setup({ DROPSITE_SITE_TOKEN_SECONDS: "90" });
    const p = page("usr_ben");
    const notes = p.sdk.db.collection("notes");
    await notes.list();
    clock.advance(40);
    await notes.list();
    const tokens = p.requests
      .filter((r) => r.url.includes("/documents"))
      .map((r) => r.auth);
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(
      p.requests.filter((r) => r.url.endsWith("/_ds/session")),
    ).toHaveLength(2);
  });

  test("M2-SDK-012 the type declarations compile in a strict project using every member", () => {
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    const project = fileURLToPath(
      new URL("./types/tsconfig.json", import.meta.url),
    );
    expect(() =>
      execFileSync(process.execPath, [tsc, "-p", project], { stdio: "pipe" }),
    ).not.toThrow();
  });

  test("ai.chat yields the pieces and done resolves with all of them", async () => {
    await setup({
      DROPSITE_AI_PROVIDER: "openai-compatible",
      DROPSITE_AI_MODEL: "m",
      DROPSITE_AI_BASE_URL: "http://models.test/v1",
    });
    await call("PATCH", "/v1/sites/my-site", { ai: true });
    const p = page("usr_ben");
    const ask = (content: string) => p.sdk.ai.chat([{ role: "user", content }]);

    const stream = ask("a b");
    const pieces: string[] = [];
    for await (const piece of stream) pieces.push(piece);
    expect(pieces).toEqual(["a ", "b "]);
    expect(await stream.done).toEqual({
      text: "a b ",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    // Nobody has to iterate.
    expect(await ask("only text").text()).toBe("only text ");
    expect(await p.sdk.ai.usage()).toMatchObject({ enabled: true, used: 10 });

    // A failure after the first piece, seen by both ways of reading.
    const broken = ask("ok boom");
    const read: string[] = [];
    await expect(
      (async () => {
        for await (const piece of broken) read.push(piece);
      })(),
    ).rejects.toMatchObject({ code: "ai_unavailable" });
    expect(read).toEqual(["ok "]);
    await expect(broken.done).rejects.toBeInstanceOf(DropsiteError);
  });

  test("ai.chat rejects with the API's error", async () => {
    await setup();
    const stream = page("usr_ben").sdk.ai.chat([
      { role: "user", content: "hi" },
    ]);
    await expect(stream.done).rejects.toMatchObject({
      code: "ai_not_configured",
      status: 503,
    });
  });
});
