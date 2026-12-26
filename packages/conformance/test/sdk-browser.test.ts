import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import { deploySite, PUBLIC } from "../src/deploy.js";
import { config, siteUrl } from "../src/config.js";
import { signUp, type Person } from "../src/people.js";

/**
 * The SDK criteria in Chromium, on pages deployed to the sites
 * (spec/milestone-2/acceptance.md#sdk-sdk). They run when
 * CONFORMANCE_BROWSER=1 and Chromium is installed for playwright-core
 * (`pnpm --filter @dropsite/conformance exec playwright-core install chromium`).
 */
const enabled = process.env.CONFORMANCE_BROWSER === "1";
const apiOrigin = new URL(config.apiUrl).origin;

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>sdk</title>
<script src="/_ds/sdk.js"></script></head>
<body><h1>sdk</h1></body></html>`;
const FILES = { "index.html": PAGE, "page.html": PAGE };

/** A tiny PNG padded to 200 KB, as bytes the page can rebuild. */
const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

let chromium: typeof import("playwright-core").chromium;

async function load() {
  chromium = (await import("playwright-core")).chromium;
}

/**
 * A browser profile with `person`'s platform session, taken from their
 * sign-up: no password sign-in, which the server limits per client IP.
 */
async function contextFor(
  browser: Browser,
  person: Person | null,
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext();
  if (person) {
    await ctx.addCookies([
      {
        name: "ds_session",
        value: person.browser.cookie(apiOrigin, "ds_session")!,
        url: apiOrigin,
      },
    ]);
  }
  return { ctx, page: await ctx.newPage() };
}

/** Answers Allow on the consent page if it shows, and waits for `finalUrl`. */
async function completeSignIn(page: Page, finalUrl: string) {
  const allow = page.locator(
    'form:has(input[name="decision"][value="allow"]) button[type="submit"]',
  );
  await Promise.race([
    allow
      .waitFor({ timeout: 15_000 })
      .then(() => allow.click())
      .catch(() => {}),
    page.waitForURL(finalUrl, { timeout: 15_000 }).catch(() => {}),
  ]);
  await page.waitForURL(finalUrl, { timeout: 15_000 });
}

/** Signs in to `site` in the page's profile and leaves the page on `path`. */
async function signInTo(page: Page, site: string, path = "/") {
  await page.goto(
    `${siteUrl(site)}_ds/login?return=${encodeURIComponent(path)}`,
  );
  await completeSignIn(page, `${siteUrl(site)}${path.slice(1)}`);
}

const user = (page: Page) =>
  page.evaluate(() => window.dropsite.auth.user()) as Promise<unknown>;

interface PageError {
  name: string;
  code: string;
  status: number;
  message: string;
  details?: Record<string, unknown>;
  requestId?: string;
}

describe.runIf(enabled && config.profile === "default")(
  "SDK in Chromium",
  () => {
    let browser: Browser;
    let ana: Person;
    let ben: Person;
    let publicSite: string;
    let privateSite: string;

    beforeAll(async () => {
      await load();
      browser = await chromium.launch();
      ana = await signUp("Ana");
      ben = await signUp("Ben");
      publicSite = uniqueName("sdkpub");
      privateSite = uniqueName("sdkpriv");
      await deploySite(ana, publicSite, FILES, PUBLIC);
      await deploySite(ana, privateSite, FILES, {});
      const invited = await api("POST", `/sites/${privateSite}/invites`, {
        token: ana.token,
        body: { email: ben.email },
      });
      expect(invited.status).toBe(201);
    });

    afterAll(async () => {
      await browser?.close();
    });

    /** A fresh browser profile; signed in to the private site as Ben when asked. */
    async function context(signedIn: boolean): Promise<{
      ctx: BrowserContext;
      page: Page;
    }> {
      const { ctx, page } = await contextFor(browser, signedIn ? ben : null);
      if (signedIn) await signInTo(page, privateSite, "/");
      return { ctx, page };
    }

    test("M2-SDK-001 auth.user() is null for a visitor who is not signed in", async () => {
      const { ctx, page } = await context(false);
      await page.goto(siteUrl(publicSite));
      expect(await user(page)).toBeNull();
      await ctx.close();
    });

    test("M2-SDK-002 auth.user() is the signed-in user", async () => {
      const { ctx, page } = await context(true);
      expect(await user(page)).toEqual({
        id: ben.id,
        name: "Ben",
        email: ben.email,
        image: null,
      });
      await ctx.close();
    });

    test("M2-SDK-003 auth.signIn() goes through sign-in and back to the same page", async () => {
      // Ben has a platform session but has never signed in to this site.
      const { ctx, page } = await contextFor(browser, ben);
      await page.goto(`${siteUrl(publicSite)}page.html?x=1`);
      expect(await user(page)).toBeNull();
      // Started after evaluate returns: signIn() navigates away at once.
      // The page starts on the URL it comes back to, so wait until it has
      // left before waiting for the return.
      const start = page.url();
      const left = page.waitForURL((url) => url.href !== start, {
        timeout: 15_000,
      });
      await page.evaluate(() => {
        setTimeout(() => void window.dropsite.auth.signIn(), 0);
      });
      await left;
      await completeSignIn(page, `${siteUrl(publicSite)}page.html?x=1`);
      expect(await user(page)).toMatchObject({ id: ben.id });
      await ctx.close();
    });

    test("M2-SDK-004 after auth.signOut(), auth.user() is null and the edge asks for a new sign-in", async () => {
      const { ctx, page } = await context(true);
      expect(await user(page)).not.toBeNull();
      await page.evaluate(() => window.dropsite.auth.signOut());
      expect(await user(page)).toBeNull();
      const res = await page.request.get(siteUrl(privateSite), {
        maxRedirects: 0,
      });
      expect(res.status()).toBe(302);
      expect(res.headers().location).toMatch(/^\/_ds\/login/);
      await ctx.close();
    });

    test("M2-SDK-005 a collection creates, gets, lists, updates and deletes", async () => {
      const { ctx, page } = await context(true);
      const result = await page.evaluate(async () => {
        const notes = window.dropsite.db.collection("notes");
        const created = await notes.create({ text: "hi" });
        const got = await notes.get(created.id);
        const listed = await notes.list({ owner: "me" });
        const updated = await notes.update(created.id, { n: 2 });
        const deleted = await notes.delete(created.id);
        const after = await notes.get(created.id);
        return { created, got, listed, updated, deleted, after };
      });
      expect(result.created).toMatchObject({
        collection: "notes",
        data: { text: "hi" },
        visibility: "site",
        ownerId: ben.id,
      });
      expect(result.got).toEqual(result.created);
      expect(
        result.listed.documents.map((d: { id: string }) => d.id),
      ).toContain(result.created.id);
      expect(result.updated.data).toEqual({ text: "hi", n: 2 });
      expect(result.deleted).toBeUndefined();
      expect(result.after).toBeNull();
      await ctx.close();
    });

    test("M2-SDK-006 an invalid collection name throws at once, without a request", async () => {
      const { ctx, page } = await context(true);
      const requests: string[] = [];
      page.on("request", (r) => requests.push(r.url()));
      const error = (await page.evaluate(() => {
        try {
          window.dropsite.db.collection("Bad Name");
          return null;
        } catch (e) {
          const err = e as InstanceType<typeof window.dropsite.DropsiteError>;
          return {
            isDropsiteError: err instanceof window.dropsite.DropsiteError,
            code: err.code,
          };
        }
      })) as { isDropsiteError: boolean; code: string } | null;
      expect(error).toEqual({
        isDropsiteError: true,
        code: "invalid_collection_name",
      });
      expect(requests).toEqual([]);
      await ctx.close();
    });

    test("M2-SDK-007 an anonymous create on a public site rejects with unauthenticated and 401", async () => {
      const { ctx, page } = await context(false);
      await page.goto(siteUrl(publicSite));
      const error = (await page.evaluate(() =>
        window.dropsite.db
          .collection("notes")
          .create({ x: 1 })
          .then(
            () => null,
            (e: { code: string; status: number }) => ({
              code: e.code,
              status: e.status,
            }),
          ),
      )) as { code: string; status: number } | null;
      expect(error).toEqual({ code: "unauthenticated", status: 401 });
      await ctx.close();
    });

    test("M2-SDK-008 a 413 document_too_large keeps code, status, message, details and requestId", async () => {
      const { ctx, page } = await context(true);
      const error = (await page.evaluate(() =>
        window.dropsite.db
          .collection("notes")
          .create({ s: "x".repeat(262_200) })
          .then(
            () => null,
            (e: PageError) => ({
              name: e.name,
              code: e.code,
              status: e.status,
              message: e.message,
              details: e.details,
              requestId: e.requestId,
            }),
          ),
      )) as PageError | null;
      expect(error).toMatchObject({
        name: "DropsiteError",
        code: "document_too_large",
        status: 413,
      });
      expect(error!.message.length).toBeGreaterThan(0);
      expect(error!.details).toMatchObject({ max: 262144 });
      expect(error!.requestId).toMatch(/^req_/);
      await ctx.close();
    });

    test("M2-SDK-010 files.upload resolves to a ready file serving the same bytes; a too large file never reaches the API", async () => {
      const { ctx, page } = await context(true);
      const result = await page.evaluate(async (header) => {
        const bytes = new Uint8Array(200 * 1024);
        bytes.set(header);
        for (let i = header.length; i < bytes.length; i++) bytes[i] = i % 251;
        const file = new File([bytes], "pic.png", { type: "image/png" });
        const ready = await window.dropsite.files.upload(file);
        const served = new Uint8Array(
          await (await fetch(ready.url!)).arrayBuffer(),
        );
        const same =
          served.length === bytes.length &&
          served.every((b, i) => b === bytes[i]);
        return { status: ready.status, same };
      }, PNG_HEADER);
      expect(result).toEqual({ status: "ready", same: true });

      const apiCalls: string[] = [];
      page.on("request", (r) => {
        if (r.url().startsWith(apiOrigin)) apiCalls.push(r.url());
      });
      const code = await page.evaluate(async () => {
        const session = (await (await fetch("/_ds/session")).json()) as {
          limits: { maxUploadBytes: number };
        };
        const big = new Blob([
          new Uint8Array(session.limits.maxUploadBytes + 1),
        ]);
        return window.dropsite.files.upload(big).then(
          () => null,
          (e: { code: string }) => e.code,
        );
      });
      expect(code).toBe("file_too_large");
      expect(apiCalls).toEqual([]);
      await ctx.close();
    });

    test("M2-SDK-011 a list survives one 503; a create that gets a 503 is not sent again", async () => {
      const { ctx, page } = await context(true);
      const documents = `${config.apiUrl}/sites/${privateSite}/collections/retry/documents`;
      let listFailures = 0;
      let creates = 0;
      await page.route(`${documents}**`, async (route) => {
        const method = route.request().method();
        if (method === "GET" && listFailures === 0) {
          listFailures++;
          return route.fulfill({
            status: 503,
            contentType: "application/json",
            headers: {
              "Access-Control-Allow-Origin": siteUrl(privateSite).slice(0, -1),
            },
            body: JSON.stringify({
              error: { code: "unavailable", message: "x" },
            }),
          });
        }
        if (method === "POST") {
          creates++;
          return route.fulfill({
            status: 503,
            contentType: "application/json",
            headers: {
              "Access-Control-Allow-Origin": siteUrl(privateSite).slice(0, -1),
            },
            body: JSON.stringify({
              error: { code: "unavailable", message: "x" },
            }),
          });
        }
        return route.continue();
      });
      const result = await page.evaluate(async () => {
        const retry = window.dropsite.db.collection("retry");
        const list = await retry.list().then(
          () => "ok",
          (e: { code: string }) => e.code,
        );
        const create = await retry.create({ a: 1 }).then(
          () => "ok",
          (e: { status: number }) => e.status,
        );
        return { list, create };
      });
      expect(result).toEqual({ list: "ok", create: 503 });
      expect(listFailures).toBe(1);
      expect(creates).toBe(1);
      await ctx.close();
    });
  },
);

describe.runIf(enabled && config.profile === "short-tokens")(
  "[short-tokens] SDK in Chromium",
  () => {
    let browser: Browser;

    beforeAll(async () => {
      await load();
      browser = await chromium.launch();
    });

    afterAll(async () => {
      await browser?.close();
    });

    test("M2-SDK-009 a call 30 seconds after the first uses a newer token", async () => {
      const ben = await signUp("Ben");
      const site = uniqueName("sdktok");
      await deploySite(ben, site, FILES, {});
      const { ctx, page } = await contextFor(browser, ben);
      await signInTo(page, site, "/");
      const tokens: string[] = [];
      page.on("request", (r) => {
        if (r.url().startsWith(apiOrigin) && r.method() === "GET") {
          const auth = r.headers().authorization;
          if (auth) tokens.push(auth);
        }
      });
      const list = () =>
        page.evaluate(() =>
          window.dropsite.db
            .collection("notes")
            .list()
            .then(() => "ok"),
        );
      expect(await list()).toBe("ok");
      await page.waitForTimeout(30_000);
      expect(await list()).toBe("ok");
      expect(tokens).toHaveLength(2);
      expect(tokens[0]).not.toBe(tokens[1]);
      await ctx.close();
    }, 90_000);
  },
);

declare global {
  interface Window {
    dropsite: typeof import("@dropsite/sdk") & {
      DropsiteError: typeof import("@dropsite/sdk").DropsiteError;
    };
  }
}
