import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const MiB = 1024 * 1024;

async function withSite(env: Record<string, string> = {}): Promise<TestApi> {
  const t = await testApi({ env });
  expect(
    (await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" }))
      .status,
  ).toBe(201);
  return t;
}
const create = (t: TestApi, files: unknown) =>
  t.call("POST", "/v1/sites/my-site/deploys", t.ana.token, { files });
const error = async (res: Response) => ((await res.json()) as ErrorJson).error;

describe("limits", () => {
  test("M1-LIMIT-001 2,001 entries answer 413 too_many_files; 2,000 are accepted", async () => {
    const t = await withSite();
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        path: `f/${i}.txt`,
        hash: sha(`${i}`),
        size: 1,
      }));
    const over = await create(t, files(2001));
    expect(over.status).toBe(413);
    const e = await error(over);
    expect(e.code).toBe("too_many_files");
    expect(e.details).toMatchObject({
      limit: "maxFilesPerDeploy",
      max: 2000,
      actual: 2001,
    });
    expect((await create(t, files(2000))).status).toBe(201);
  });

  test("M1-LIMIT-002 a 10,485,761-byte entry answers 413 file_too_large naming it; 10,485,760 is accepted", async () => {
    const t = await withSite();
    const over = await create(t, [
      { path: "big.bin", hash: sha("x"), size: 10 * MiB + 1 },
    ]);
    expect(over.status).toBe(413);
    const e = await error(over);
    expect(e.code).toBe("file_too_large");
    expect(e.details).toMatchObject({
      limit: "maxFileBytes",
      max: 10 * MiB,
      actual: 10 * MiB + 1,
      path: "big.bin",
    });
    expect(
      (await create(t, [{ path: "big.bin", hash: sha("x"), size: 10 * MiB }]))
        .status,
    ).toBe(201);
  });

  test("M1-LIMIT-003 sizes adding up to 52,428,801 answer 413 site_too_large; 52,428,800 is accepted", async () => {
    const t = await withSite();
    const files = (last: number) => [
      ...Array.from({ length: 4 }, (_, i) => ({
        path: `p${i}.bin`,
        hash: sha(`${i}`),
        size: 10 * MiB,
      })),
      { path: "last.bin", hash: sha("last"), size: last },
    ];
    const over = await create(
      t,
      files(10 * MiB + 1)
        .map((f, i) => (i === 4 ? { ...f, size: 10 * MiB } : f))
        .concat({ path: "one.bin", hash: sha("one"), size: 1 }),
    );
    expect(over.status).toBe(413);
    const e = await error(over);
    expect(e.code).toBe("site_too_large");
    expect(e.details).toMatchObject({
      limit: "maxDeployBytes",
      max: 50 * MiB,
      actual: 50 * MiB + 1,
    });
    expect((await create(t, files(10 * MiB))).status).toBe(201);
  });

  test("M1-LIMIT-004 a create body over 4 MiB answers 413 payload_too_large", async () => {
    const t = await withSite();
    const res = await t.app.request("/v1/sites/my-site/deploys", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${t.ana.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        files: [{ path: "x".repeat(4 * MiB), hash: sha("x"), size: 1 }],
      }),
    });
    expect(res.status).toBe(413);
    expect((await error(res)).code).toBe("payload_too_large");
  });

  test("M1-LIMIT-005 with DROPSITE_RATE_DEPLOYS_PER_HOUR=3 the fourth create answers 429 with Retry-After", async () => {
    const t = await withSite({ DROPSITE_RATE_DEPLOYS_PER_HOUR: "3" });
    const files = [{ path: "a.txt", hash: sha("a"), size: 1 }];
    for (let i = 0; i < 3; i++)
      expect((await create(t, files)).status).toBe(201);
    const res = await create(t, files);
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get("retry-after")!;
    expect(retryAfter).toMatch(/^[1-9]\d*$/);
    expect(Number(retryAfter)).toBeLessThanOrEqual(3600);
    const e = await error(res);
    expect(e.code).toBe("rate_limited");
    expect(e.details).toMatchObject({ limit: "deploysPerHour", max: 3 });

    t.clock.advance(Number(retryAfter));
    expect((await create(t, files)).status).toBe(201);
  });

  test("M1-LIMIT-006 with DROPSITE_RATE_CLAIMS_PER_HOUR=2 the third claim answers 429", async () => {
    const t = await testApi({ env: { DROPSITE_RATE_CLAIMS_PER_HOUR: "2" } });
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "one-site" }))
        .status,
    ).toBe(201);
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "two-site" }))
        .status,
    ).toBe(201);
    const res = await t.call("POST", "/v1/sites", t.ana.token, {
      name: "three-site",
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
    expect(await t.registry.getSite("three-site")).toBeNull();
    // Ben has his own budget.
    expect(
      (await t.call("POST", "/v1/sites", t.ben.token, { name: "bens-site" }))
        .status,
    ).toBe(201);
  });

  test("M1-LIMIT-007 with DROPSITE_MAX_FILE_BYTES=1024 a 1,025-byte file answers 413 with details.max 1024", async () => {
    const t = await withSite({ DROPSITE_MAX_FILE_BYTES: "1024" });
    const res = await create(t, [
      { path: "a.bin", hash: sha("a"), size: 1025 },
    ]);
    expect(res.status).toBe(413);
    const e = await error(res);
    expect(e.code).toBe("file_too_large");
    expect(e.details).toMatchObject({ max: 1024, actual: 1025, path: "a.bin" });
  });

  test("M1-LIMIT-008 every error response has code, message and requestId equal to X-Request-Id", async () => {
    const t = await withSite({ DROPSITE_RATE_DEPLOYS_PER_HOUR: "1" });
    const files = [{ path: "a.txt", hash: sha("a"), size: 1 }];
    await create(t, files);
    const responses = [
      await t.call("GET", "/v1/sites"),
      await t.call("GET", "/v1/sites/nope-site", t.ana.token),
      await t.call("POST", "/v1/sites", t.ana.token, { name: "Bad" }),
      await create(t, files),
      await t.call("PATCH", "/v1/sites", t.ana.token),
    ];
    for (const res of responses) {
      const e = await error(res);
      expect(typeof e.code).toBe("string");
      expect(e.message.length).toBeGreaterThan(0);
      expect(e.requestId).toBe(res.headers.get("x-request-id"));
    }
  });

  test("the per-token request limit answers 429 and counts only authenticated, non-upload calls", async () => {
    const t = await withSite({ DROPSITE_RATE_REQUESTS_PER_MINUTE: "3" });
    // withSite's claim was call 1. Rejected authentication does not count.
    for (let i = 0; i < 5; i++)
      expect((await t.call("GET", "/v1/me", "ds_pat_bad")).status).toBe(401);
    expect((await t.call("GET", "/v1/me", t.ana.token)).status).toBe(200);
    expect((await t.call("GET", "/v1/sites", t.ana.token)).status).toBe(200);
    const res = await t.call("GET", "/v1/me", t.ana.token);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect((await error(res)).details).toMatchObject({
      limit: "requestsPerMinute",
      max: 3,
    });
    // Another token is not affected, and uploads never count.
    expect((await t.call("GET", "/v1/me", t.ben.token)).status).toBe(200);
    expect(
      (
        await t.app.request("/v1/uploads/whatever", {
          method: "PUT",
          body: "x",
        })
      ).status,
    ).toBe(403);
    t.clock.advance(60);
    expect((await t.call("GET", "/v1/me", t.ana.token)).status).toBe(200);
  });

  test("ownership is checked before rate limits, and rate limits before the body", async () => {
    const t = await withSite({ DROPSITE_RATE_DEPLOYS_PER_HOUR: "1" });
    await create(t, [{ path: "a.txt", hash: sha("a"), size: 1 }]);
    const notOwned = await t.call(
      "POST",
      "/v1/sites/my-site/deploys",
      t.ben.token,
      { files: [] },
    );
    expect(notOwned.status).toBe(404);
    const limited = await t.call(
      "POST",
      "/v1/sites/my-site/deploys",
      t.ana.token,
      { files: "not a manifest" },
    );
    expect(limited.status).toBe(429);
  });
});
