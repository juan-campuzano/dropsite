import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Browser } from "playwright-core";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import {
  browserEnabled,
  contextFor,
  launchChromium,
  signInTo,
} from "../src/chromium.js";
import { dropsite, freshHome, loginArgs } from "../src/cli.js";
import { config, onAws, siteUrl } from "../src/config.js";
import { deploySite } from "../src/deploy.js";
import { liveSite, signUp, type Person } from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

describeProfile("default", "CLI, milestone 4 (built binary)", () => {
  test.skipIf(onAws)(
    "M4-CLI-001 ai enable, usage and disable, also with --json",
    async () => {
      if (!existsSync(config.cli))
        throw new Error(`Build the CLI first: pnpm --filter dropsite build`);
      const ana = await signUp("Ana");
      const site = await liveSite(ana, "private", "m4cli");
      const home = freshHome();
      expect(dropsite(home, loginArgs(), { stdin: ana.token }).code).toBe(0);

      const on = dropsite(home, ["ai", "enable", "--site", site]);
      expect(on.code, on.stderr).toBe(0);
      expect(on.stdout).toContain(`AI is on for ${site}`);
      const usage = dropsite(home, ["ai", "usage", "--site", site, "--json"]);
      expect(usage.code, usage.stderr).toBe(0);
      expect(JSON.parse(usage.stdout)).toMatchObject({
        site,
        usage: { enabled: true, used: 0, limit: 50_000, siteUsed: 0 },
      });
      const off = dropsite(home, ["ai", "disable", "--site", site, "--json"]);
      expect(off.code, off.stderr).toBe(0);
      expect(JSON.parse(off.stdout).site.ai).toBe(false);
      expect(
        (await api("GET", `/sites/${site}`, { token: ana.token })).body.ai,
      ).toBe(false);
      expect(dropsite(home, ["ai", "toggle", "--site", site]).code).toBe(2);
    },
  );
});

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>ai</title>
<script src="/_ds/sdk.js"></script></head>
<body><pre id="out"></pre></body></html>`;

describe.runIf(browserEnabled && config.profile === "default" && !onAws)(
  "SDK in Chromium, milestone 4",
  () => {
    let browser: Browser;
    let ana: Person;
    let site: string;

    beforeAll(async () => {
      browser = await launchChromium();
      ana = await signUp("Ana");
      site = uniqueName("sdkai");
      await deploySite(ana, site, { "index.html": PAGE }, {});
      const on = await api("PATCH", `/sites/${site}`, {
        token: ana.token,
        body: { ai: true },
      });
      expect(on.status).toBe(200);
    });

    afterAll(async () => {
      await browser?.close();
    });

    test("M4-AI-013 a page shows the answer as it arrives", async () => {
      const { ctx, page } = await contextFor(browser, ana);
      await signInTo(page, site, "/");
      await page.goto(siteUrl(site));
      const result = await page.evaluate(async () => {
        const out = document.getElementById("out")!;
        const stream = window.dropsite.ai.chat([
          { role: "user", content: "Hi" },
        ]);
        let pieces = 0;
        for await (const text of stream) {
          out.textContent += text;
          pieces++;
        }
        return { pieces, shown: out.textContent, done: await stream.done };
      });
      expect(result.pieces).toBeGreaterThan(1);
      expect(result.shown).toBe("Hello from the fake model.");
      expect(result.done).toMatchObject({
        text: result.shown,
        finishReason: "stop",
      });
      await ctx.close();
    });
  },
);
