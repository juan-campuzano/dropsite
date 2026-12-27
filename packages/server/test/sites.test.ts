import { beforeEach, describe, expect, test } from "vitest";
import { BUILT_IN_RESERVED_NAMES } from "../src/names.js";
import {
  recordingStorage,
  testApi,
  type ErrorJson,
  type TestApi,
} from "./helpers.js";

interface SiteJson {
  name: string;
  url: string;
  visibility: string;
  ownerId: string;
  createdAt: string;
  liveDeployId: string | null;
  lastDeployedAt: string | null;
}

const code = async (res: Response) =>
  ((await res.json()) as ErrorJson).error.code;

describe("sites API", () => {
  let t: TestApi;
  const claim = (
    name: unknown,
    as = t.ana.token,
    extra: Record<string, unknown> = {},
  ) => t.call("POST", "/v1/sites", as, { name, ...extra });

  beforeEach(async () => {
    t = await testApi();
  });

  test("M1-NAME-001 valid names are claimed with 201", async () => {
    for (const name of ["abc", "my-site", "a1-b2-c3", `a${"b".repeat(61)}c`]) {
      const res = await claim(name);
      expect(res.status, name).toBe(201);
      expect(((await res.json()) as SiteJson).name).toBe(name);
    }
  });

  test("M1-NAME-002 invalid names answer 400 invalid_site_name", async () => {
    const invalid = [
      "ab",
      "a".repeat(64),
      "-abc",
      "abc-",
      "a--b",
      "xn--abc",
      "My-Site",
      "my_site",
      "my.site",
      "café",
      "",
    ];
    for (const name of invalid) {
      const res = await claim(name);
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await code(res), JSON.stringify(name)).toBe("invalid_site_name");
    }
    expect((await t.registry.listSitesByOwner(t.ana.id)).length).toBe(0);
  });

  test("a missing or non-string name answers 400 invalid_request", async () => {
    expect(await code(await t.call("POST", "/v1/sites", t.ana.token, {}))).toBe(
      "invalid_request",
    );
    expect(await code(await claim(42))).toBe("invalid_request");
    expect(
      await code(await t.call("POST", "/v1/sites", t.ana.token, ["abc"])),
    ).toBe("invalid_request");
    expect(
      await code(await claim("abc", t.ana.token, { visibility: "secret" })),
    ).toBe("invalid_request");
  });

  test("M1-NAME-003 built-in reserved names answer 409 site_name_reserved", async () => {
    // More than 20 claims in an hour: the criterion raises the claim rate
    // limit so the default of 20 does not answer 429 first.
    t = await testApi({ env: { DROPSITE_RATE_CLAIMS_PER_HOUR: "100" } });
    expect(BUILT_IN_RESERVED_NAMES.size).toBe(22);
    for (const name of BUILT_IN_RESERVED_NAMES) {
      const res = await claim(name);
      expect(res.status, name).toBe(409);
      expect(await code(res), name).toBe("site_name_reserved");
    }
  });

  test("M1-NAME-004 names from DROPSITE_RESERVED_NAMES are reserved", async () => {
    t = await testApi({ env: { DROPSITE_RESERVED_NAMES: "medium" } });
    const res = await claim("medium");
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("site_name_reserved");
  });

  test("M1-NAME-005 another user's name answers 409 site_name_taken", async () => {
    await claim("shared-name");
    const res = await claim("shared-name", t.ben.token);
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("site_name_taken");
  });

  test("M1-NAME-006 claiming one's own name again answers 200 with the same site", async () => {
    const first = (await (await claim("my-site")).json()) as SiteJson;
    const again = await claim("my-site");
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(first);
    const list = (await (
      await t.call("GET", "/v1/sites", t.ana.token)
    ).json()) as { sites: SiteJson[] };
    expect(list.sites).toHaveLength(1);
  });

  test("M1-NAME-007 concurrent claims of a free name: one 201, others 200 or 409", async () => {
    const tokens = Array.from({ length: 10 }, (_, i) =>
      i % 2 ? t.ben.token : t.ana.token,
    );
    const results = await Promise.all(
      tokens.map((tok) => claim("race-name", tok)),
    );
    const winner = results.findIndex((r) => r.status === 201);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    for (const [i, res] of results.entries()) {
      if (i === winner) continue;
      if (tokens[i] === tokens[winner]) expect(res.status).toBe(200);
      else {
        expect(res.status).toBe(409);
        expect(await code(res)).toBe("site_name_taken");
      }
    }
  });

  test("M1-NAME-008 the 21st site answers 403 site_limit_reached with details.max 20", async () => {
    // More than 20 claims in an hour: the criterion raises the claim rate
    // limit so the default of 20 does not answer 429 first.
    t = await testApi({ env: { DROPSITE_RATE_CLAIMS_PER_HOUR: "100" } });
    for (let i = 0; i < 20; i++)
      expect((await claim(`site-${i}`)).status).toBe(201);
    const res = await claim("one-more");
    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorJson;
    expect(body.error.code).toBe("site_limit_reached");
    expect(body.error.details).toMatchObject({
      limit: "maxSitesPerUser",
      max: 20,
    });
  });

  test("M2-VIS-001 a site claimed without visibility is private", async () => {
    const res = await claim("vis-default");
    expect(res.status).toBe(201);
    expect(((await res.json()) as SiteJson).visibility).toBe("private");
  });

  test("M2-VIS-002 claims accept signed-in and public, and refuse other values", async () => {
    for (const visibility of ["signed-in", "public"]) {
      const res = await claim(`vis-${visibility}`, t.ana.token, { visibility });
      expect(res.status).toBe(201);
      expect(((await res.json()) as SiteJson).visibility).toBe(visibility);
    }
    const res = await claim("vis-secret", t.ana.token, {
      visibility: "secret",
    });
    expect(res.status).toBe(400);
    expect(await code(res)).toBe("invalid_request");
    expect(await t.registry.getSite("vis-secret")).toBeNull();
  });

  test("M2-VIS-003 claiming an owned private site with public keeps it private", async () => {
    expect((await claim("vis-owned")).status).toBe(201);
    const res = await claim("vis-owned", t.ana.token, { visibility: "public" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as SiteJson).visibility).toBe("private");
    expect((await t.registry.getSite("vis-owned"))?.visibility).toBe("private");
  });

  test("M1-NAME-010 a new site is private, has no live deploy and has the right URL", async () => {
    const site = (await (await claim("my-site")).json()) as SiteJson;
    expect(site).toEqual({
      name: "my-site",
      url: "http://my-site.apps.localhost:8080/",
      visibility: "private",
      ai: false,
      ownerId: t.ana.id,
      createdAt: t.clock().toISOString(),
      liveDeployId: null,
      lastDeployedAt: null,
    });

    t = await testApi({
      env: {
        DROPSITE_API_ORIGIN: "https://api.example.com",
        DROPSITE_APPS_DOMAIN: "apps.example.com",
      },
    });
    const secure = (await (await claim("my-site")).json()) as SiteJson;
    expect(secure.url).toBe("https://my-site.apps.example.com/");
  });

  test("M1-OWN-001 another user's site looks exactly like a missing one", async () => {
    await claim("ana-site");
    const forBen = await t.call("GET", "/v1/sites/ana-site", t.ben.token);
    const missing = await t.call("GET", "/v1/sites/nobody-site", t.ben.token);
    const invalid = await t.call("GET", "/v1/sites/Not_Valid", t.ben.token);
    const deleteForBen = await t.call(
      "DELETE",
      "/v1/sites/ana-site",
      t.ben.token,
    );
    for (const res of [forBen, missing, invalid, deleteForBen])
      expect(res.status).toBe(404);
    const strip = async (res: Response) => ({
      ...((await res.json()) as ErrorJson).error,
      requestId: "",
    });
    const expected = await strip(missing);
    expect(expected.code).toBe("site_not_found");
    expect(await strip(forBen)).toEqual(expected);
    expect(await strip(invalid)).toEqual(expected);
    expect(await strip(deleteForBen)).toEqual(expected);
    expect(await t.registry.getSite("ana-site")).not.toBeNull();
  });

  test("M1-OWN-002 GET /sites lists exactly the caller's sites, sorted by name", async () => {
    for (const n of ["ana-c", "ana-a", "ana-b"]) await claim(n);
    for (const n of ["ben-a", "ben-b"]) await claim(n, t.ben.token);
    const res = await t.call("GET", "/v1/sites", t.ana.token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sites: SiteJson[] };
    expect(body.sites.map((s) => s.name)).toEqual(["ana-a", "ana-b", "ana-c"]);
  });

  test("M1-OWN-003 deleting answers 204, removes the files and then GET answers 404", async () => {
    const storage = recordingStorage();
    t = await testApi({ storage });
    await claim("live-site");
    const res = await t.call("DELETE", "/v1/sites/live-site", t.ana.token);
    expect(res.status).toBe(204);
    expect(storage.removed).toEqual(["live-site"]);
    const after = await t.call("GET", "/v1/sites/live-site", t.ana.token);
    expect(after.status).toBe(404);
    expect(await code(after)).toBe("site_not_found");
    expect(
      (await t.call("DELETE", "/v1/sites/live-site", t.ana.token)).status,
    ).toBe(404);
  });

  test("M1-OWN-004 during the cooldown only the previous owner can claim the name", async () => {
    await claim("gone-site");
    await t.call("DELETE", "/v1/sites/gone-site", t.ana.token);
    t.clock.advance(29 * 24 * 3600);
    const ben = await claim("gone-site", t.ben.token);
    expect(ben.status).toBe(409);
    expect(await code(ben)).toBe("site_name_unavailable");
    expect((await claim("gone-site")).status).toBe(201);
  });

  test("M1-OWN-005 after the cooldown anyone can claim the name", async () => {
    await claim("old-site");
    await t.call("DELETE", "/v1/sites/old-site", t.ana.token);
    t.clock.advance(30 * 24 * 3600 + 1);
    expect((await claim("old-site", t.ben.token)).status).toBe(201);
  });

  test("M1-OWN-005 with DROPSITE_NAME_COOLDOWN_DAYS=0 anyone can claim at once", async () => {
    t = await testApi({ env: { DROPSITE_NAME_COOLDOWN_DAYS: "0" } });
    await claim("old-site");
    await t.call("DELETE", "/v1/sites/old-site", t.ana.token);
    expect((await claim("old-site", t.ben.token)).status).toBe(201);
  });

  test("M1-OWN-006 deleting one of 20 sites makes room for a new one", async () => {
    // More than 20 claims in an hour: the criterion raises the claim rate
    // limit so the default of 20 does not answer 429 first.
    t = await testApi({ env: { DROPSITE_RATE_CLAIMS_PER_HOUR: "100" } });
    for (let i = 0; i < 20; i++) await claim(`site-${i}`);
    expect((await claim("site-new")).status).toBe(403);
    expect(
      (await t.call("DELETE", "/v1/sites/site-3", t.ana.token)).status,
    ).toBe(204);
    expect((await claim("site-new")).status).toBe(201);
  });

  test("site routes require authentication", async () => {
    for (const [method, path] of [
      ["GET", "/v1/sites"],
      ["POST", "/v1/sites"],
      ["GET", "/v1/sites/abc"],
      ["DELETE", "/v1/sites/abc"],
    ] as const) {
      expect((await t.call(method, path)).status).toBe(401);
    }
  });

  test("authentication is checked before the body", async () => {
    const res = await t.app.request("/v1/sites", {
      method: "POST",
      body: "{not json",
    });
    expect(res.status).toBe(401);
  });
});
