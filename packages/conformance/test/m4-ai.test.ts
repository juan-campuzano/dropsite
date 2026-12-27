import { execSync } from "node:child_process";
import { beforeAll, expect, test } from "vitest";
import { api } from "../src/api.js";
import { aiSite, chat, events, marker, seen, usage, user } from "../src/ai.js";
import { config, onAws } from "../src/config.js";
import {
  cast,
  invite,
  liveSite,
  signInToSite,
  siteToken,
  signUp,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

// These run against the Docker setup, where a fake server stands in for the
// model; AWS has its own live criterion (M4-AI-016).
describeProfile("default", "AI proxy (M4-AI)", () => {
  let ana: Person;
  let ben: Person;
  let site: string;
  let anaSite: string;
  let benSite: string;

  beforeAll(async () => {
    if (onAws) return;
    ({ ana, ben } = await cast());
    site = await aiSite(ana);
    await invite(ana, site, ben.email);
    await signInToSite(ben, site);
    [anaSite, benSite] = await Promise.all([
      siteToken(ana, site),
      siteToken(ben, site),
    ]);
  });

  test.skipIf(onAws)(
    "M4-AI-001 a chat streams the pieces and counts the tokens",
    async () => {
      const before = (await usage(site, benSite)).body.used;
      const res = await chat(site, benSite, user("Hi"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const stream = events(await res.text());
      expect(
        stream
          .filter((e) => e.event === "delta")
          .map((e) => e.data.text)
          .join(""),
      ).toBe("Hello from the fake model.");
      expect(stream.filter((e) => e.event !== "delta")).toEqual([
        {
          event: "done",
          data: {
            finishReason: "stop",
            usage: { inputTokens: 24, outputTokens: 15 },
            remainingTokens: 50_000 - before - 39,
          },
        },
      ]);
      expect((await usage(site, benSite)).body).toMatchObject({
        enabled: true,
        used: before + 39,
        limit: 50_000,
      });
      const owner = await usage(site, ana.token);
      expect(owner.body.siteUsed).toBeGreaterThanOrEqual(39);
      expect((await usage(site, anaSite)).body.siteUsed).toBeUndefined();
    },
  );

  test.skipIf(onAws)(
    "M4-AI-002 no token, no chat, also on a public site",
    async () => {
      const open = await aiSite(ana, "public");
      const res = await chat(open, undefined, user("Hi"));
      expect(res.status).toBe(401);
      expect((await api("GET", `/sites/${open}/ai/usage`)).status).toBe(401);
    },
  );

  test.skipIf(onAws)(
    "M4-AI-003 AI is off until the owner turns it on",
    async () => {
      const off = await liveSite(ana, "private", "m4");
      const res = await chat(off, ana.token, user("Hi"));
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("ai_not_enabled");
      const other = await api("PATCH", `/sites/${off}`, {
        token: ben.token,
        body: { ai: true },
      });
      expect(other.status).toBe(404);
    },
  );

  test.skipIf(onAws)(
    "M4-AI-005 a call that does not fit the user's budget",
    async () => {
      const small = await aiSite(ana);
      await (await chat(small, ana.token, user("[usage:49000] Hi"))).text();
      const mark = marker();
      const res = await chat(small, ana.token, user(mark));
      expect(res.status).toBe(429);
      expect((await res.json()).error).toMatchObject({
        code: "ai_quota_exceeded",
        details: { limit: "aiTokensPerUserPerDay", max: 50_000 },
      });
      expect((await seen(mark)).requests).toBe(0);
      // Another user's budget is untouched.
      await invite(ana, small, ben.email);
      const token = await siteToken(ben, small);
      expect((await chat(small, token, user("Hi"))).status).toBe(200);
    },
  );

  test.skipIf(onAws)(
    "M4-AI-007 concurrent calls never reserve past a budget",
    async () => {
      const busy = await aiSite(ana);
      const stop = new AbortController();
      // Each reserves about 34,000 of 50,000, so only one fits at a time.
      const body = {
        ...user(`[slow] ${"x".repeat(30_000)}`),
        maxTokens: 4096,
      };
      const answers = await Promise.all(
        Array.from({ length: 5 }, () =>
          chat(busy, ana.token, body, stop.signal),
        ),
      );
      expect(answers.map((r) => r.status).sort()).toEqual([
        200, 429, 429, 429, 429,
      ]);
      stop.abort();
    },
  );

  test.skipIf(onAws)(
    "M4-AI-008 leaving aborts the provider and stays counted",
    async () => {
      const left = await aiSite(ana);
      const mark = marker();
      const stop = new AbortController();
      const res = await chat(
        left,
        ana.token,
        user(`[slow] ${mark}`),
        stop.signal,
      );
      const reader = res.body!.getReader();
      await reader.read();
      stop.abort();
      await expect.poll(async () => (await seen(mark)).aborted).toBe(1);
      // The reservation: the content, 16 for the message and 1,024 of output.
      expect((await usage(left, ana.token)).body.used).toBe(
        `[slow] ${mark}`.length + 16 + 1024,
      );
    },
  );

  test.skipIf(onAws)("M4-AI-009 a provider failure", async () => {
    const broken = await aiSite(ana);
    const before = await chat(broken, ana.token, user("[fail] Hi"));
    expect(before.status).toBe(502);
    expect((await before.json()).error.code).toBe("ai_unavailable");
    expect((await usage(broken, ana.token)).body.used).toBe(0);
    const after = await chat(broken, ana.token, user("[fail-after] Hi"));
    expect(after.status).toBe(200);
    const stream = events(await after.text());
    expect(stream.at(-1)).toMatchObject({
      event: "error",
      data: { error: { code: "ai_unavailable" } },
    });
    expect((await usage(broken, ana.token)).body.used).toBeGreaterThan(1000);
  });

  test.skipIf(onAws)("M4-AI-010 the eleventh call in a minute", async () => {
    const often = await aiSite(ana);
    // Stay clear of the end of a fixed window.
    const second = new Date().getUTCSeconds();
    if (second > 40)
      await new Promise((r) => setTimeout(r, (61 - second) * 1000));
    for (let i = 0; i < 10; i++) {
      const res = await chat(often, ana.token, user("Hi"));
      expect(res.status).toBe(200);
      await res.text();
    }
    const res = await chat(often, ana.token, user("Hi"));
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe("rate_limited");
  });

  test.skipIf(onAws)(
    "M4-AI-011 bad requests never reach the provider",
    async () => {
      const strict = await aiSite(ana);
      const mark = marker();
      for (const [body, status] of [
        [{ messages: [] }, 400],
        [{ ...user(mark), model: "other" }, 400],
        [{ messages: [{ role: "assistant", content: mark }] }, 400],
        [user(mark + "x".repeat(32 * 1024)), 413],
      ] as const) {
        const res = await chat(strict, ana.token, body);
        expect(res.status).toBe(status);
      }
      expect((await seen(mark)).requests).toBe(0);
    },
  );

  test.skipIf(onAws)(
    "M4-AI-012 no log line holds a message or an answer",
    async () => {
      const quiet = await aiSite(ana);
      const secret = `secret-${marker()}`;
      await (await chat(quiet, ana.token, user(secret))).text();
      await (await chat(quiet, ana.token, user(`[fail] ${secret}`))).text();
      const logs = execSync(config.logs, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      expect(logs).toContain(quiet);
      expect(logs).not.toContain(secret);
      expect(logs).not.toContain("the fake model");
    },
  );
});

describeProfile("ai-off", "without an AI provider (M4-AI)", () => {
  test.skipIf(onAws)("M4-AI-004 503 ai_not_configured", async () => {
    const ana = await signUp("Ana");
    const site = await aiSite(ana);
    const res = await chat(site, ana.token, user("Hi"));
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("ai_not_configured");
    expect((await usage(site, ana.token)).body.enabled).toBe(false);
  });
});

// Uses up the instance's budget for the day, which the registry keeps across
// restarts: conformance.sh runs this profile after every other AI criterion.
describeProfile("ai-budget", "the instance budget (M4-AI)", () => {
  test.skipIf(onAws)("M4-AI-006 one site's use stops another's", async () => {
    const [ana, ben] = await Promise.all([signUp("Ana"), signUp("Ben")]);
    const first = await aiSite(ana);
    await (await chat(first, ana.token, user("[usage:500000] Hi"))).text();
    const second = await aiSite(ben);
    const res = await chat(second, ben.token, user("Hi"));
    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatchObject({
      code: "ai_quota_exceeded",
      details: { limit: "aiTokensPerDay" },
    });
  });
});
