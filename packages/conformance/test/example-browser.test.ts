import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Browser, Page } from "playwright-core";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import {
  browserEnabled,
  completeSignIn,
  contextFor,
  launchChromium,
} from "../src/chromium.js";
import { config, repoRoot, siteUrl } from "../src/config.js";
import { deploySite } from "../src/deploy.js";
import { cast, invite, type Person } from "../src/people.js";

/** The files of examples/voting, as deployed by `dropsite deploy`. */
function votingFiles(): Record<string, string> {
  const dir = path.join(repoRoot, "examples", "voting");
  return Object.fromEntries(
    readdirSync(dir).map((name) => [
      name,
      readFileSync(path.join(dir, name), "utf8"),
    ]),
  );
}

const totals = (page: Page) =>
  page.$$eval("#totals li", (items) =>
    Object.fromEntries(
      items.map((li) => [
        (li as HTMLElement).dataset.choice,
        Number((li as HTMLElement).dataset.count),
      ]),
    ),
  );

describe.runIf(browserEnabled && config.profile === "default")(
  "the voting example in Chromium",
  () => {
    let browser: Browser;
    let ana: Person;
    let ben: Person;
    let cid: Person;
    let site: string;

    beforeAll(async () => {
      browser = await launchChromium();
      ({ ana, ben, cid } = await cast());
      site = uniqueName("vote");
      await deploySite(ana, site, votingFiles(), {});
      await invite(ana, site, ben.email);
    });

    afterAll(async () => {
      await browser?.close();
    });

    test("M2-EXAMPLE-001 Ben signs in and votes once, changing his vote; Ana sees the totals; Cid gets no access", async () => {
      const listVotes = async () =>
        (
          await api("GET", `/sites/${site}/collections/votes/documents`, {
            token: ana.token,
          })
        ).body.documents as Array<{
          ownerId: string;
          data: { choice: string };
        }>;

      // Ben: the edge sends him to sign in; he consents and lands on the page.
      const benView = await contextFor(browser, ben);
      await benView.page.goto(siteUrl(site));
      await completeSignIn(benView.page, siteUrl(site));
      await benView.page.waitForSelector("body[data-ready=true]");
      await benView.page.click('button[data-choice="beach"]');
      await benView.page.waitForSelector(
        'button[data-choice="beach"][aria-pressed="true"]',
      );
      let stored = await listVotes();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        ownerId: ben.id,
        data: { choice: "beach" },
      });

      await benView.page.click('button[data-choice="city"]');
      await benView.page.waitForSelector(
        'button[data-choice="city"][aria-pressed="true"]',
      );
      stored = await listVotes();
      expect(stored).toHaveLength(1);
      expect(stored[0]!.data.choice).toBe("city");
      await benView.ctx.close();

      // Ana, the owner, sees everyone's votes in the totals.
      const anaView = await contextFor(browser, ana);
      await anaView.page.goto(siteUrl(site));
      await completeSignIn(anaView.page, siteUrl(site));
      await anaView.page.waitForSelector("body[data-ready=true]");
      expect(await totals(anaView.page)).toEqual({
        mountains: 0,
        beach: 0,
        city: 1,
      });
      await anaView.ctx.close();

      // Cid is not invited: /authorize shows the no-access page.
      const cidView = await contextFor(browser, cid);
      const response = await cidView.page.goto(siteUrl(site));
      await cidView.page.waitForLoadState();
      expect(new URL(cidView.page.url()).pathname).toBe("/authorize");
      expect(response?.status()).toBe(403);
      await cidView.ctx.close();
    });
  },
);
