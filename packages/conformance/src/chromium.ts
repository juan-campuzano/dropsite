import type { Browser, BrowserContext, Page } from "playwright-core";
import { apiOrigin } from "./browser.js";
import { COOKIE, siteUrl } from "./config.js";
import { edgeSettled } from "./transport.js";
import type { Person } from "./people.js";

/**
 * Chromium for the browser criteria. They run when CONFORMANCE_BROWSER=1 and
 * Chromium is installed for playwright-core
 * (`pnpm --filter @dropsite/conformance exec playwright-core install chromium`).
 */
export const browserEnabled = process.env.CONFORMANCE_BROWSER === "1";

export async function launchChromium(): Promise<Browser> {
  const { chromium } = await import("playwright-core");
  return chromium.launch();
}

/**
 * A browser profile with `person`'s platform session, taken from their
 * sign-up: no password sign-in, which the server limits per client IP.
 */
export async function contextFor(
  browser: Browser,
  person: Person | null,
): Promise<{ ctx: BrowserContext; page: Page }> {
  await edgeSettled();
  const ctx = await browser.newContext();
  if (person) {
    await ctx.addCookies([
      {
        name: COOKIE.session,
        value: person.browser.cookie(apiOrigin, COOKIE.session)!,
        url: apiOrigin,
        secure: apiOrigin.startsWith("https:"),
      },
    ]);
  }
  return { ctx, page: await ctx.newPage() };
}

/** Answers Allow on the consent page if it shows, and waits for `finalUrl`. */
export async function completeSignIn(page: Page, finalUrl: string) {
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
export async function signInTo(page: Page, site: string, path = "/") {
  await edgeSettled();
  await page.goto(
    `${siteUrl(site)}_ds/login?return=${encodeURIComponent(path)}`,
  );
  await completeSignIn(page, `${siteUrl(site)}${path.slice(1)}`);
}
