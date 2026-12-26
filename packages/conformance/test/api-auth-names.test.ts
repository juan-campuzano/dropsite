import { describe, expect, test } from "vitest";
import { newUser, revokeTokens, uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import { siteUrl } from "../src/config.js";
import { claim } from "../src/deploy.js";
import { describeProfile } from "../src/profiles.js";

const RESERVED =
  "abuse admin api app assets auth cdn dashboard docs dropsite ftp help login mail panel root security smtp static status support www".split(
    " ",
  );

describeProfile("default", "authentication", () => {
  test("M1-AUTH-001 no Authorization header answers 401 with WWW-Authenticate: Bearer", async () => {
    const res = await api("GET", "/sites");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    expect(res.body.error.code).toBe("unauthenticated");
  });

  test("M1-AUTH-002 a token never issued gets the same answer as no token", async () => {
    const none = await api("GET", "/sites");
    const res = await api("GET", "/me", { token: `ds_pat_${"Q".repeat(43)}` });
    expect(res.status).toBe(401);
    expect({ ...res.body.error, requestId: "" }).toEqual({
      ...none.body.error,
      requestId: "",
    });
  });

  test("M1-AUTH-003 a token revoked with the admin command answers 401", async () => {
    const ana = newUser("Ana");
    expect((await api("GET", "/me", { token: ana.token })).status).toBe(200);
    revokeTokens(ana);
    expect((await api("GET", "/me", { token: ana.token })).status).toBe(401);
  });

  test("M1-AUTH-004 GET /me returns the token's user", async () => {
    const ana = newUser("Ana");
    const res = await api("GET", "/me", { token: ana.token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: ana.id,
      name: "Ana",
      email: ana.email,
    });
  });

  test("M1-AUTH-005 authenticated responses carry Cache-Control: no-store and X-Request-Id", async () => {
    const ana = newUser("Ana");
    for (const res of [
      await api("GET", "/me", { token: ana.token }),
      await api("GET", "/sites", { token: ana.token }),
    ]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("x-request-id")).toBeTruthy();
    }
  });

  test("M1-AUTH-006 tokens printed by tokens create have the documented format", () => {
    expect(newUser("Ana").token).toMatch(/^ds_pat_[A-Za-z0-9_-]{43}$/);
  });
});

describeProfile("default", "names", () => {
  test("M1-NAME-001 valid names are claimed with 201", async () => {
    const ana = newUser("Ana");
    for (const name of [
      uniqueName("abc"),
      uniqueName("my-site"),
      uniqueName("a1-b2-c3"),
    ]) {
      expect((await claim(ana, name)).status).toBe(201);
    }
    const long = uniqueName("long").padEnd(63, "x");
    expect(long).toHaveLength(63);
    expect((await claim(ana, long)).status).toBe(201);
  });

  test("M1-NAME-002 invalid names answer 400 invalid_site_name", async () => {
    const ana = newUser("Ana");
    for (const name of [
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
    ]) {
      const res = await claim(ana, name);
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(res.body.error.code).toBe("invalid_site_name");
    }
  });

  test("M1-NAME-003 every built-in reserved name answers 409 site_name_reserved", async () => {
    // Split over two users: one user may claim 20 names an hour.
    const users = [newUser("Ana"), newUser("Ana")];
    for (const [i, name] of RESERVED.entries()) {
      const res = await claim(users[i % 2]!, name);
      expect(res.status, name).toBe(409);
      expect(res.body.error.code).toBe("site_name_reserved");
    }
  });

  test("M1-NAME-004 a name from DROPSITE_RESERVED_NAMES (medium) is reserved", async () => {
    const res = await claim(newUser("Ana"), "medium");
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("site_name_reserved");
  });

  test("M1-NAME-005 another user's name answers 409 site_name_taken", async () => {
    const name = uniqueName("shared-name");
    await claim(newUser("Ana"), name);
    const res = await claim(newUser("Ben"), name);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("site_name_taken");
  });

  test("M1-NAME-006 claiming one's own name again answers 200 with the same site", async () => {
    const ana = newUser("Ana");
    const name = uniqueName("my-site");
    const first = await claim(ana, name);
    const again = await claim(ana, name);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(
      (await api("GET", "/sites", { token: ana.token })).body.sites,
    ).toHaveLength(1);
  });

  test("M1-NAME-007 10 concurrent claims of a free name: one 201, the rest 200 or 409", async () => {
    const ana = newUser("Ana");
    const ben = newUser("Ben");
    const name = uniqueName("race");
    const claimants = Array.from({ length: 10 }, (_, i) => (i % 2 ? ben : ana));
    const results = await Promise.all(claimants.map((u) => claim(u, name)));
    const winner = results.findIndex((r) => r.status === 201);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    results.forEach((r, i) => {
      if (i !== winner)
        expect(r.status).toBe(claimants[i] === claimants[winner] ? 200 : 409);
    });
  });

  test("M2-VIS-001 a site claimed without visibility is private", async () => {
    const ana = newUser("Ana");
    const res = await claim(ana, uniqueName("vis"));
    expect(res.status).toBe(201);
    expect(res.body.visibility).toBe("private");
  });

  test("M2-VIS-002 claims accept signed-in and public, and refuse other values", async () => {
    const ana = newUser("Ana");
    for (const visibility of ["signed-in", "public"]) {
      const res = await claim(ana, uniqueName("vis"), { visibility });
      expect(res.status).toBe(201);
      expect(res.body.visibility).toBe(visibility);
    }
    const name = uniqueName("vis");
    const res = await claim(ana, name, { visibility: "secret" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_request");
    expect(
      (await api("GET", `/sites/${name}`, { token: ana.token })).status,
    ).toBe(404);
  });

  test("M2-VIS-003 claiming an owned private site with public keeps it private", async () => {
    const ana = newUser("Ana");
    const name = uniqueName("vis");
    expect((await claim(ana, name)).status).toBe(201);
    const res = await claim(ana, name, { visibility: "public" });
    expect(res.status).toBe(200);
    expect(res.body.visibility).toBe("private");
  });

  test("M1-NAME-010 a new site is private, has no live deploy, and has the documented URL", async () => {
    const ana = newUser("Ana");
    const name = uniqueName("fresh");
    const res = await claim(ana, name);
    expect(res.body).toMatchObject({
      name,
      visibility: "private",
      liveDeployId: null,
      lastDeployedAt: null,
      ownerId: ana.id,
      url: siteUrl(name),
    });
  });
});

describeProfile("many-claims", "names over the claim rate", () => {
  test("M1-NAME-008 with 20 sites, another claim answers 403 site_limit_reached with details.max 20", async () => {
    const ana = newUser("Ana");
    for (let i = 0; i < 20; i++)
      expect((await claim(ana, uniqueName("lim"))).status).toBe(201);
    const res = await claim(ana, uniqueName("one-more"));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("site_limit_reached");
    expect(res.body.error.details.max).toBe(20);
  });
});

describe("the suite knows its profile", () => {
  test("profile is set", () => {
    expect(["default", "tight", "many-claims"]).toContain(
      process.env.CONFORMANCE_PROFILE ?? "default",
    );
  });
});
