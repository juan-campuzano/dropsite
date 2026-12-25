import { beforeEach, describe, expect, test } from "vitest";
import {
  isValidInviteEmail,
  normalizeEmail,
  siteAccess,
} from "../src/access.js";
import type { SiteRecord } from "../src/ports.js";
import { createMemoryRegistry } from "../src/testing/index.js";
import { testApi, type ErrorJson, type TestApi } from "./helpers.js";

async function code(res: Response): Promise<string> {
  return ((await res.json()) as ErrorJson).error.code;
}

describe("visibility changes (spec/milestone-2/visibility-and-access.md)", () => {
  let t: TestApi;

  beforeEach(async () => {
    t = await testApi();
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" }))
        .status,
    ).toBe(201);
  });

  test("M2-VIS-004 the owner can PATCH each visibility and GET agrees", async () => {
    for (const visibility of ["public", "signed-in", "private"]) {
      const res = await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
        visibility,
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { visibility: string }).visibility).toBe(
        visibility,
      );
      const got = await t.call("GET", "/v1/sites/my-site", t.ana.token);
      expect(((await got.json()) as { visibility: string }).visibility).toBe(
        visibility,
      );
      expect(t.storage.isPublic("my-site")).toBe(visibility === "public");
    }
    const again = await t.call("PATCH", "/v1/sites/my-site", t.ana.token, {
      visibility: "private",
    });
    expect(again.status).toBe(200);
  });

  test("M2-VIS-005 another user's PATCH answers 404 site_not_found and changes nothing", async () => {
    const res = await t.call("PATCH", "/v1/sites/my-site", t.ben.token, {
      visibility: "public",
    });
    expect(res.status).toBe(404);
    expect(await code(res)).toBe("site_not_found");
    const got = await t.call("GET", "/v1/sites/my-site", t.ana.token);
    expect(((await got.json()) as { visibility: string }).visibility).toBe(
      "private",
    );
    expect(t.storage.isPublic("my-site")).toBe(false);
  });

  test("PATCH refuses unknown values and other fields", async () => {
    for (const body of [
      {},
      { visibility: "hidden" },
      { visibility: "public", name: "other" },
      [],
    ]) {
      const res = await t.call("PATCH", "/v1/sites/my-site", t.ana.token, body);
      expect(res.status).toBe(400);
      expect(await code(res)).toBe("invalid_request");
    }
  });

  test("a site claimed public gets the edge marker; private and signed-in do not", async () => {
    await t.call("POST", "/v1/sites", t.ana.token, {
      name: "open-site",
      visibility: "public",
    });
    await t.call("POST", "/v1/sites", t.ana.token, {
      name: "club-site",
      visibility: "signed-in",
    });
    expect(t.storage.isPublic("open-site")).toBe(true);
    expect(t.storage.isPublic("club-site")).toBe(false);
    expect(t.storage.isPublic("my-site")).toBe(false);
  });
});

describe("invites", () => {
  let t: TestApi;
  const invites = (path = "") => `/v1/sites/my-site/invites${path}`;

  beforeEach(async () => {
    t = await testApi();
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
  });

  test("M2-INVITE-001 emails are trimmed and lowercased; inviting twice answers 200", async () => {
    const first = await t.call("POST", invites(), t.ana.token, {
      email: "Ben@Example.com ",
    });
    expect(first.status).toBe(201);
    const invite = (await first.json()) as { email: string; createdAt: string };
    expect(invite.email).toBe("ben@example.com");
    expect(invite.createdAt).toBe(t.clock().toISOString());

    const second = await t.call("POST", invites(), t.ana.token, {
      email: "ben@example.com",
    });
    expect(second.status).toBe(200);

    const list = await t.call("GET", invites(), t.ana.token);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      invites: [{ email: "ben@example.com", createdAt: invite.createdAt }],
    });
  });

  test("invites are listed sorted by email", async () => {
    for (const email of [
      "zoe@example.com",
      "ana@example.com",
      "max@example.com",
    ])
      await t.call("POST", invites(), t.ana.token, { email });
    const { invites: list } = (await (
      await t.call("GET", invites(), t.ana.token)
    ).json()) as { invites: Array<{ email: string }> };
    expect(list.map((i) => i.email)).toEqual([
      "ana@example.com",
      "max@example.com",
      "zoe@example.com",
    ]);
  });

  test("M2-INVITE-002 malformed emails answer 400 invalid_email", async () => {
    const long = `${"a".repeat(255 - "@example.com".length)}@example.com`;
    expect(long).toHaveLength(255);
    for (const email of ["ben", "@example.com", "a@b", "a@@b.com", long]) {
      const res = await t.call("POST", invites(), t.ana.token, { email });
      expect(res.status, email).toBe(400);
      expect(await code(res)).toBe("invalid_email");
    }
    const missing = await t.call("POST", invites(), t.ana.token, {});
    expect(await code(missing)).toBe("invalid_request");
  });

  test("M2-INVITE-003 removing an invite answers 204, then 404 invite_not_found", async () => {
    await t.call("POST", invites(), t.ana.token, { email: "ben@example.com" });
    const res = await t.call(
      "DELETE",
      invites(`/${encodeURIComponent("Ben@Example.com")}`),
      t.ana.token,
    );
    expect(res.status).toBe(204);
    const again = await t.call(
      "DELETE",
      invites(`/${encodeURIComponent("ben@example.com")}`),
      t.ana.token,
    );
    expect(again.status).toBe(404);
    expect(await code(again)).toBe("invite_not_found");
  });

  test("M2-INVITE-004 another user cannot list, add or remove invites", async () => {
    await t.call("POST", invites(), t.ana.token, { email: "cid@example.com" });
    for (const res of [
      await t.call("GET", invites(), t.ben.token),
      await t.call("POST", invites(), t.ben.token, {
        email: "ben@example.com",
      }),
      await t.call(
        "DELETE",
        invites(`/${encodeURIComponent("cid@example.com")}`),
        t.ben.token,
      ),
    ]) {
      expect(res.status).toBe(404);
      expect(await code(res)).toBe("site_not_found");
    }
    const list = (await (
      await t.call("GET", invites(), t.ana.token)
    ).json()) as { invites: unknown[] };
    expect(list.invites).toHaveLength(1);
  });

  test("M2-INVITE-005 the 101st invite answers 403 invite_limit_reached", async () => {
    const site = (await t.registry.getSite("my-site"))!;
    for (let i = 0; i < 100; i++) {
      await t.registry.addInvite(site.id, `user${i}@example.com`, {
        now: t.clock(),
        max: 100,
      });
    }
    const res = await t.call("POST", invites(), t.ana.token, {
      email: "one-more@example.com",
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as ErrorJson;
    expect(body.error.code).toBe("invite_limit_reached");
    expect(body.error.details?.max).toBe(100);
  });

  test("M2-INVITE-006 a site claimed again after deletion starts with no invites", async () => {
    await t.call("POST", invites(), t.ana.token, { email: "ben@example.com" });
    expect(
      (await t.call("DELETE", "/v1/sites/my-site", t.ana.token)).status,
    ).toBe(204);
    expect(
      (await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" }))
        .status,
    ).toBe(201);
    const list = (await (
      await t.call("GET", invites(), t.ana.token)
    ).json()) as { invites: unknown[] };
    expect(list.invites).toEqual([]);
  });
});

describe("consents API", () => {
  let t: TestApi;

  beforeEach(async () => {
    t = await testApi();
    await t.call("POST", "/v1/sites", t.ana.token, {
      name: "my-site",
      visibility: "signed-in",
    });
  });

  test("GET /consents lists the caller's consents and DELETE withdraws one", async () => {
    const site = (await t.registry.getSite("my-site"))!;
    await t.registry.grantConsent(t.ben.id, site.id, { now: t.clock() });

    const list = await t.call("GET", "/v1/consents", t.ben.token);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      consents: [{ site: "my-site", createdAt: t.clock().toISOString() }],
    });
    const anas = await t.call("GET", "/v1/consents", t.ana.token);
    expect(await anas.json()).toEqual({ consents: [] });

    const res = await t.call("DELETE", "/v1/consents/my-site", t.ben.token);
    expect(res.status).toBe(204);
    expect(await t.registry.hasConsent(t.ben.id, site.id)).toBe(false);

    const again = await t.call("DELETE", "/v1/consents/my-site", t.ben.token);
    expect(again.status).toBe(404);
    expect(await code(again)).toBe("consent_not_found");
    const unknown = await t.call("DELETE", "/v1/consents/No_Site", t.ben.token);
    expect(await code(unknown)).toBe("consent_not_found");
  });

  test("deleting a site deletes the consents given to it", async () => {
    const site = (await t.registry.getSite("my-site"))!;
    await t.registry.grantConsent(t.ben.id, site.id, { now: t.clock() });
    await t.call("DELETE", "/v1/sites/my-site", t.ana.token);
    const list = await t.call("GET", "/v1/consents", t.ben.token);
    expect(await list.json()).toEqual({ consents: [] });
  });
});

describe("the shared access check", () => {
  const registry = createMemoryRegistry();
  const site = (visibility: SiteRecord["visibility"], id: string): SiteRecord =>
    ({
      id,
      name: "my-site",
      ownerId: "usr_ana",
      visibility,
      createdAt: "2027-01-10T15:00:00.000Z",
      liveDeployId: null,
      lastDeployedAt: null,
    }) as SiteRecord;
  const ben = { id: "usr_ben", email: "Ben@Example.com", emailVerified: true };
  const now = new Date("2027-01-10T15:00:00.000Z");

  test("the owner is always allowed, without consent", async () => {
    for (const v of ["private", "signed-in", "public"] as const)
      expect(
        await siteAccess(registry, site(v, "site_owner"), {
          id: "usr_ana",
          email: "ana@example.com",
          emailVerified: false,
        }),
      ).toBe("allowed");
  });

  test("a missing site is denied", async () => {
    expect(await siteAccess(registry, null, ben)).toBe("denied");
  });

  test("signed-in and public sites need consent, then allow", async () => {
    for (const v of ["signed-in", "public"] as const) {
      const s = site(v, `site_${v}`);
      expect(await siteAccess(registry, s, ben)).toBe("needs_consent");
      await registry.grantConsent(ben.id, s.id, { now });
      expect(await siteAccess(registry, s, ben)).toBe("allowed");
    }
  });

  test("a private site allows only a verified, invited, consenting user", async () => {
    const s = site("private", "site_private");
    expect(await siteAccess(registry, s, ben)).toBe("denied");
    await registry.addInvite(s.id, "ben@example.com", { now, max: 100 });
    expect(
      await siteAccess(registry, s, { ...ben, emailVerified: false }),
    ).toBe("denied");
    expect(await siteAccess(registry, s, ben)).toBe("needs_consent");
    await registry.grantConsent(ben.id, s.id, { now });
    expect(await siteAccess(registry, s, ben)).toBe("allowed");
    expect(await siteAccess(registry, site("private", "site_other"), ben)).toBe(
      "denied",
    );
  });

  test("email helpers", () => {
    expect(normalizeEmail("  Ben@Example.COM ")).toBe("ben@example.com");
    expect(isValidInviteEmail("ben@example.com")).toBe(true);
    expect(isValidInviteEmail("ben@mail.example.co")).toBe(true);
    for (const bad of [
      "ben",
      "@example.com",
      "a@b",
      "a@@b.com",
      "a@.com",
      "a@b.",
      "a b@c.com",
    ])
      expect(isValidInviteEmail(bad), bad).toBe(false);
  });
});
