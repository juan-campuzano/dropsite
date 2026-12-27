/**
 * The criteria of milestones 3 and 4 that only a real deployment on AWS and
 * Neon can show (their acceptance.md). deploy/aws/conformance.sh runs them
 * with the `live` profile.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import { newUser, uniqueName } from "../src/admin.js";
import { aiSite, chat, events, user as ask } from "../src/ai.js";
import { api, upload } from "../src/api.js";
import { apiOrigin, rawRequest } from "../src/browser.js";
import { dropsite, freshHome, loginArgs } from "../src/cli.js";
import { config, onAws, siteUrl } from "../src/config.js";
import {
  claim,
  createDeploy,
  deploySite,
  entry,
  finalize,
  sha,
  PUBLIC,
} from "../src/deploy.js";
import { edgeGet } from "../src/edge.js";
import { signInToSite, signUp, siteOrigin } from "../src/people.js";
import { describeProfile } from "../src/profiles.js";
import { publish, subscriber } from "../src/realtime.js";
import { edgeSettled } from "../src/transport.js";

/** Set by deploy/aws/conformance.sh from the stack's outputs. */
const FUNCTION = process.env.CONFORMANCE_AWS_FUNCTION ?? "";
const BUCKET = process.env.CONFORMANCE_AWS_BUCKET ?? "";
const REGION = "us-east-1";

const aws = (...args: string[]) =>
  execFileSync("aws", [...args, "--region", REGION, "--output", "text"], {
    encoding: "utf8",
  }).trim();

/** The site asked now, without waiting for the consistency window. */
const now = (site: string, route = "", cookie?: string) =>
  rawRequest(`${siteUrl(site)}${route}`, {
    settle: false,
    headers: cookie ? { cookie } : {},
  });

/** Passes within 30 seconds, asking every second. */
const within30Seconds = (check: () => Promise<void>) =>
  vi.waitFor(check, { timeout: 30_000, interval: 1000 });

describeProfile("live", "AWS", () => {
  test.runIf(onAws)(
    "M3-DEPLOY-002 after deploy.sh, `dropsite deploy` gives a working https URL",
    async () => {
      const user = newUser("Ana");
      const home = freshHome();
      expect(
        dropsite(home, loginArgs(), { stdin: `${user.token}\n` }).code,
      ).toBe(0);
      const folder = mkdtempSync(path.join(tmpdir(), "dropsite-live-"));
      const site = uniqueName("live");
      writeFileSync(path.join(folder, "index.html"), site);
      const deployed = dropsite(home, ["deploy", folder, "--site", site]);
      expect(deployed.stdout, deployed.stderr).toBe(`${siteUrl(site)}\n`);
      const shared = dropsite(home, ["visibility", "public", "--site", site]);
      expect(shared.code, shared.stderr).toBe(0);
      await edgeSettled();
      const res = await now(site);
      expect([res.status, res.text]).toEqual([200, site]);
    },
  );

  test.runIf(onAws)(
    "M3-EDGE-007 a finalize, a visibility change and a delete are each served within 30 seconds",
    async () => {
      const user = newUser("Ana");
      const site = uniqueName("live");
      await deploySite(user, site, { "index.html": "one" }, PUBLIC);
      await within30Seconds(async () =>
        expect((await now(site)).text).toBe("one"),
      );
      await deploySite(user, site, { "index.html": "two" }, PUBLIC);
      await within30Seconds(async () =>
        expect((await now(site)).text).toBe("two"),
      );
      const patched = await api("PATCH", `/sites/${site}`, {
        token: user.token,
        body: { visibility: "private" },
      });
      expect(patched.status).toBe(200);
      await within30Seconds(async () =>
        expect((await now(site)).status).toBe(302),
      );
      const deleted = await api("DELETE", `/sites/${site}`, {
        token: user.token,
      });
      expect(deleted.status).toBe(204);
      await within30Seconds(async () =>
        expect((await now(site)).status).toBe(404),
      );
    },
  );

  test.runIf(onAws)(
    "M3-EDGE-008 with the API's concurrency at 0, public sites and signed-in visitors are still served",
    async () => {
      const ana = await signUp("Ana");
      const open = uniqueName("live");
      const closed = uniqueName("live");
      await deploySite(ana, open, { "index.html": "open" }, PUBLIC);
      await deploySite(ana, closed, { "index.html": "closed" }, {});
      expect((await signInToSite(ana, closed)).last.status).toBe(200);
      const cookie = [...ana.browser.cookies(new URL(siteOrigin(closed)).host)]
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");

      const reserved = aws(
        "lambda",
        "get-function-concurrency",
        "--function-name",
        FUNCTION,
        "--query",
        "ReservedConcurrentExecutions",
      );
      const setConcurrency = (value: string) =>
        aws(
          "lambda",
          "put-function-concurrency",
          "--function-name",
          FUNCTION,
          "--reserved-concurrent-executions",
          value,
        );
      setConcurrency("0");
      try {
        // The API is really off.
        await within30Seconds(async () =>
          expect(
            (await rawRequest(`${apiOrigin}/healthz`)).status,
          ).toBeGreaterThanOrEqual(400),
        );
        await edgeSettled();
        expect((await now(open)).text).toBe("open");
        expect((await now(closed, "", cookie)).text).toBe("closed");
      } finally {
        if (/^\d+$/.test(reserved)) setConcurrency(reserved);
        else
          aws(
            "lambda",
            "delete-function-concurrency",
            "--function-name",
            FUNCTION,
          );
        // The criteria that follow need the API back.
        await within30Seconds(async () =>
          expect((await rawRequest(`${apiOrigin}/healthz`)).status).toBe(200),
        );
      }
    },
  );

  test.runIf(onAws)(
    "M3-API-001 the Lambda URL without the origin secret answers 403",
    async () => {
      const url = aws(
        "lambda",
        "get-function-url-config",
        "--function-name",
        FUNCTION,
        "--query",
        "FunctionUrl",
      );
      for (const route of ["healthz", "v1/me"])
        expect((await fetch(new URL(route, url))).status, route).toBe(403);
    },
  );

  test.runIf(onAws)(
    "M3-STORAGE-002 S3 refuses other content, another length and an altered URL, and stages nothing",
    async () => {
      const user = newUser("Ana");
      const site = uniqueName("live");
      expect((await claim(user, site, PUBLIC)).status).toBe(201);
      const created = await createDeploy(user, site, [entry("f", "abcd")]);
      const u = created.body.uploads![0]!;
      expect((await upload(u, "abce")).status).toBe(400);
      expect((await upload(u, "abcde")).status).toBe(403);
      expect((await upload(u, "abc")).status).toBe(403);
      const altered = { ...u, url: u.url.replace("/staging/", "/sites/") };
      expect((await upload(altered, "abcd")).status).toBe(403);
      const finalized = await finalize(user, site, created.body.id);
      expect((finalized.body as any).error.details.missing).toEqual([
        sha("abcd"),
      ]);
    },
  );

  test.runIf(onAws)(
    "M3-STORAGE-005 nothing outside sites/ is readable through the sites distribution or the bucket's URL",
    async () => {
      const user = newUser("Ana");
      const site = uniqueName("live");
      const deploy = await deploySite(user, site, { "index.html": "x" });
      const manifest = `manifests/${site}/${deploy.id}.json`;
      for (const route of [
        `/${manifest}`,
        `/../../${manifest}`,
        `/%2e%2e/%2e%2e/${manifest}`,
        `/..%2f..%2f${manifest}`,
      ]) {
        const res = await edgeGet(site, route);
        expect(res.status, route).toBe(404);
        expect(res.text, route).not.toContain("index.html");
      }
      for (const key of [manifest, `sites/${site}/${deploy.id}/index.html`]) {
        const res = await fetch(
          `https://${BUCKET}.s3.${REGION}.amazonaws.com/${key}`,
        );
        expect(res.status, key).toBe(403);
      }
    },
  );

  // Needs a Neon API key to see the compute's state.
  const neon = process.env.NEON_API_KEY;
  const project = process.env.NEON_PROJECT_ID;

  test.runIf(onAws)(
    "M3-API-005 after 10 idle minutes the compute is suspended, /healthz leaves it so and /v1/me wakes it",
    async () => {
      expect(
        neon && project,
        "set NEON_API_KEY and NEON_PROJECT_ID for this criterion",
      ).toBeTruthy();
      const computeState = async () => {
        const res = await fetch(
          `https://console.neon.tech/api/v2/projects/${project}/endpoints`,
          { headers: { authorization: `Bearer ${neon}` } },
        );
        expect(res.status).toBe(200);
        const { endpoints } = (await res.json()) as {
          endpoints: { current_state: string }[];
        };
        return endpoints.map((e) => e.current_state);
      };
      const user = newUser("Ana");
      await new Promise((resolve) => setTimeout(resolve, 10.5 * 60_000));
      expect(await computeState()).toEqual(["idle"]);
      expect((await fetch(`${apiOrigin}/healthz`)).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      expect(await computeState()).toEqual(["idle"]);
      const start = Date.now();
      const me = await fetch(`${config.apiUrl}/me`, {
        headers: { authorization: `Bearer ${user.token}` },
      });
      expect(me.status).toBe(200);
      expect(Date.now() - start).toBeLessThan(15_000);
    },
  );

  test.runIf(onAws)(
    "M4-AI-016 an answer arrives in pieces through CloudFront",
    async () => {
      const ana = newUser("Ana");
      const site = await aiSite(ana);
      const res = await chat(site, ana.token, {
        ...ask("Count from 1 to 200, in words."),
        maxTokens: 600,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");

      // Each read of the body that carried a piece of the answer.
      const decoder = new TextDecoder();
      const reads: number[] = [];
      let body = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        const text = decoder.decode(chunk, { stream: true });
        if (text.includes("event: delta")) reads.push(Date.now());
        body += text;
      }
      expect(reads.length).toBeGreaterThan(1);
      expect(reads.at(-1)!).toBeGreaterThan(reads[0]!);
      expect(events(body).at(-1)!.event).toBe("done");
    },
  );

  test.runIf(onAws)(
    "M4-RT-013 AppSync delivers collection events and channel messages",
    async () => {
      const ana = await signUp("Ana");
      const site = uniqueName("live");
      await deploySite(ana, site, { "index.html": "rt" }, {});
      const listening = await subscriber(site, ana.token, [
        { kind: "collection", name: "notes" },
        { kind: "channel", name: "room" },
      ]);
      const created = await api(
        "POST",
        `/sites/${site}/collections/notes/documents`,
        { token: ana.token, body: { data: { n: 1 } } },
      );
      expect(created.status).toBe(201);
      expect((await publish(site, ana.token, "room", "hi")).status).toBe(202);
      await listening.until((e) => e.id === created.body.id);
      await listening.until(
        (e) => e.data === "hi" && e.from.id === ana.id && e.from.name === "Ana",
      );
      listening.close();
    },
  );
});
