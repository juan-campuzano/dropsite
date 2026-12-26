import { beforeAll, expect, test } from "vitest";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import { rawRequest } from "../src/browser.js";
import { cast, liveSite, siteOrigin, type Person } from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

describeProfile("default", "visibility (M2-VIS)", () => {
  let ana: Person;
  let ben: Person;

  beforeAll(async () => {
    ({ ana, ben } = await cast());
  });

  test("M2-VIS-001 a claim without visibility is private", async () => {
    const res = await api("POST", "/sites", {
      token: ana.token,
      body: { name: uniqueName("vis") },
    });
    expect(res.status).toBe(201);
    expect(res.body.visibility).toBe("private");
  });

  test("M2-VIS-002 claims take signed-in and public; an unknown visibility creates nothing", async () => {
    for (const visibility of ["signed-in", "public"]) {
      const res = await api("POST", "/sites", {
        token: ana.token,
        body: { name: uniqueName("vis"), visibility },
      });
      expect(res.status).toBe(201);
      expect(res.body.visibility).toBe(visibility);
    }
    const name = uniqueName("vis");
    const bad = await api("POST", "/sites", {
      token: ana.token,
      body: { name, visibility: "secret" },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_request");
    expect(
      (await api("GET", `/sites/${name}`, { token: ana.token })).status,
    ).toBe(404);
  });

  test("M2-VIS-003 claiming an owned private site again with public keeps it private", async () => {
    const name = uniqueName("vis");
    await api("POST", "/sites", { token: ana.token, body: { name } });
    const again = await api("POST", "/sites", {
      token: ana.token,
      body: { name, visibility: "public" },
    });
    expect(again.status).toBe(200);
    expect(again.body.visibility).toBe("private");
  });

  test("M2-VIS-004 PATCH sets each visibility and GET agrees", async () => {
    const name = uniqueName("vis");
    await api("POST", "/sites", { token: ana.token, body: { name } });
    for (const visibility of ["public", "signed-in", "private"]) {
      const res = await api("PATCH", `/sites/${name}`, {
        token: ana.token,
        body: { visibility },
      });
      expect(res.status).toBe(200);
      expect(res.body.visibility).toBe(visibility);
      expect(
        (await api("GET", `/sites/${name}`, { token: ana.token })).body
          .visibility,
      ).toBe(visibility);
    }
  });

  test("M2-VIS-005 another user's PATCH is site_not_found and changes nothing", async () => {
    const name = uniqueName("vis");
    await api("POST", "/sites", { token: ana.token, body: { name } });
    const res = await api("PATCH", `/sites/${name}`, {
      token: ben.token,
      body: { visibility: "public" },
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("site_not_found");
    expect(
      (await api("GET", `/sites/${name}`, { token: ana.token })).body
        .visibility,
    ).toBe("private");
  });

  test("M2-VIS-006 making a public site private sends the next visitor to sign in", async () => {
    const site = await liveSite(ana, "public");
    expect((await rawRequest(`${siteOrigin(site)}/`)).status).toBe(200);
    await api("PATCH", `/sites/${site}`, {
      token: ana.token,
      body: { visibility: "private" },
    });
    const res = await rawRequest(`${siteOrigin(site)}/`);
    expect(res.status).toBe(302);
    expect(res.header("location")).toBe("/_ds/login?return=%2F");
  });

  test("M2-VIS-007 making a private site public serves it without a session", async () => {
    const site = await liveSite(ana, "private");
    expect((await rawRequest(`${siteOrigin(site)}/`)).status).toBe(302);
    await api("PATCH", `/sites/${site}`, {
      token: ana.token,
      body: { visibility: "public" },
    });
    const res = await rawRequest(`${siteOrigin(site)}/`);
    expect(res.status).toBe(200);
    expect(res.text).toBe(`<h1>${site}</h1>`);
  });
});

describeProfile("default", "invites (M2-INVITE)", () => {
  let ana: Person;
  let ben: Person;
  let site: string;

  beforeAll(async () => {
    ({ ana, ben } = await cast());
    site = uniqueName("inv");
    await api("POST", "/sites", { token: ana.token, body: { name: site } });
  });

  const add = (email: string, token = ana.token, name = site) =>
    api("POST", `/sites/${name}/invites`, { token, body: { email } });

  test("M2-INVITE-001 an invite is normalized, idempotent and listed once", async () => {
    const first = await add("Ben@Example.com ");
    expect(first.status).toBe(201);
    expect(first.body.email).toBe("ben@example.com");
    expect((await add("ben@example.com")).status).toBe(200);
    const list = await api("GET", `/sites/${site}/invites`, {
      token: ana.token,
    });
    expect(
      list.body.invites.filter(
        (i: { email: string }) => i.email === "ben@example.com",
      ),
    ).toHaveLength(1);
  });

  test("M2-INVITE-002 invalid emails answer invalid_email", async () => {
    for (const email of [
      "ben",
      "@example.com",
      "a@b",
      "a@@b.com",
      `${"a".repeat(243)}@example.com`,
    ]) {
      const res = await add(email);
      expect(res.status, email).toBe(400);
      expect(res.body.error.code).toBe("invalid_email");
    }
  });

  test("M2-INVITE-003 removing an invite twice answers 204 then invite_not_found", async () => {
    await add("dee@example.com");
    const path = `/sites/${site}/invites/${encodeURIComponent("dee@example.com")}`;
    expect((await api("DELETE", path, { token: ana.token })).status).toBe(204);
    const again = await api("DELETE", path, { token: ana.token });
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe("invite_not_found");
  });

  test("M2-INVITE-004 another user cannot list, add or remove invites", async () => {
    for (const res of [
      await api("GET", `/sites/${site}/invites`, { token: ben.token }),
      await add("x@example.com", ben.token),
      await api(
        "DELETE",
        `/sites/${site}/invites/${encodeURIComponent("ben@example.com")}`,
        { token: ben.token },
      ),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("site_not_found");
    }
  });

  test("M2-INVITE-005 the 101st invite is refused", async () => {
    const full = uniqueName("inv");
    await api("POST", "/sites", { token: ana.token, body: { name: full } });
    for (let i = 0; i < 100; i++)
      expect((await add(`u${i}@example.com`, ana.token, full)).status).toBe(
        201,
      );
    const over = await add("one-more@example.com", ana.token, full);
    expect(over.status).toBe(403);
    expect(over.body.error.code).toBe("invite_limit_reached");
    expect(over.body.error.details.max).toBe(100);
  });

  test("M2-INVITE-006 a site claimed again after deletion has no invites", async () => {
    const name = uniqueName("inv");
    await api("POST", "/sites", { token: ana.token, body: { name } });
    await add("ben@example.com", ana.token, name);
    expect(
      (await api("DELETE", `/sites/${name}`, { token: ana.token })).status,
    ).toBe(204);
    // The name cooldown applies to other users; the last owner may claim it again.
    const again = await api("POST", "/sites", {
      token: ana.token,
      body: { name },
    });
    expect(again.status).toBe(201);
    const list = await api("GET", `/sites/${name}/invites`, {
      token: ana.token,
    });
    expect(list.body.invites).toEqual([]);
  });
});
