import { expect, test } from "vitest";
import { either } from "../src/config.js";
import { newUser, uniqueName } from "../src/admin.js";
import { api, upload } from "../src/api.js";
import {
  claim,
  createAndUpload,
  deploySite,
  entry,
  finalize,
  PUBLIC,
} from "../src/deploy.js";
import { edgeGet } from "../src/edge.js";
import { describeProfile } from "../src/profiles.js";

describeProfile("default", "ownership and sites", () => {
  test("M1-OWN-001 another user's site looks exactly like a missing one", async () => {
    const ana = newUser("Ana");
    const ben = newUser("Ben");
    const site = uniqueName("ana-site");
    await claim(ana, site, PUBLIC);
    const pending = await createAndUpload(ana, site, { "index.html": "x" });
    const strip = (b: { error: object }) => ({ ...b.error, requestId: "" });
    const missing = await api("GET", `/sites/${uniqueName("nobody")}`, {
      token: ben.token,
    });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("site_not_found");
    const answers = [
      await api("GET", `/sites/${site}`, { token: ben.token }),
      await api("DELETE", `/sites/${site}`, { token: ben.token }),
      await api("POST", `/sites/${site}/deploys`, {
        token: ben.token,
        body: { files: [entry("a.txt", "a")] },
      }),
      await api("GET", `/sites/${site}/deploys`, { token: ben.token }),
      await finalize(ben, site, pending.id),
    ];
    for (const res of answers) {
      expect(res.status).toBe(404);
      expect(strip(res.body)).toEqual(strip(missing.body));
    }
  });

  test("M1-OWN-002 GET /sites lists exactly the caller's sites", async () => {
    const ana = newUser("Ana");
    const ben = newUser("Ben");
    const anas = [uniqueName("a"), uniqueName("b"), uniqueName("c")];
    for (const n of anas) await claim(ana, n, PUBLIC);
    for (let i = 0; i < 2; i++) await claim(ben, uniqueName("ben"), PUBLIC);
    const res = await api("GET", "/sites", { token: ana.token });
    expect(res.body.sites.map((s: { name: string }) => s.name).sort()).toEqual(
      [...anas].sort(),
    );
  });

  test("M1-OWN-003 deleting a live site answers 204; its URL gets the platform 404 and GET answers 404", async () => {
    const ana = newUser("Ana");
    const site = uniqueName("live");
    await deploySite(ana, site, { "index.html": "<h1>bye</h1>" });
    expect((await edgeGet(site, "/")).status).toBe(200);
    expect(
      (await api("DELETE", `/sites/${site}`, { token: ana.token })).status,
    ).toBe(204);
    const platform = await edgeGet(uniqueName("never"), "/");
    const after = await edgeGet(site, "/");
    expect(after.status).toBe(404);
    expect(after.body.equals(platform.body)).toBe(true);
    const get = await api("GET", `/sites/${site}`, { token: ana.token });
    expect(get.status).toBe(404);
    expect(get.body.error.code).toBe("site_not_found");
  });

  test("M1-OWN-004 during the cooldown only the previous owner can claim the name", async () => {
    const ana = newUser("Ana");
    const ben = newUser("Ben");
    const site = uniqueName("gone");
    await claim(ana, site, PUBLIC);
    await api("DELETE", `/sites/${site}`, { token: ana.token });
    const res = await claim(ben, site, PUBLIC);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("site_name_unavailable");
    expect((await claim(ana, site, PUBLIC)).status).toBe(201);
  });

  test("M1-OWN-007 after deleting a site, its pending deploy's upload URLs stop and nothing is served", async () => {
    const ana = newUser("Ana");
    const site = uniqueName("pend");
    await claim(ana, site, PUBLIC);
    const created = await api("POST", `/sites/${site}/deploys`, {
      token: ana.token,
      body: { files: [entry("index.html", "never")] },
    });
    expect(
      (await api("DELETE", `/sites/${site}`, { token: ana.token })).status,
    ).toBe(204);
    const res = await upload(created.body.uploads[0], "never");
    // S3 cannot know the site is gone: the upload may succeed.
    expect(either([403, 410], [200])).toContain(res.status);
    expect((await edgeGet(site, "/")).status).toBe(404);
  });
});

describeProfile("tight", "cooldown of 0 days", () => {
  test("M1-OWN-005 after the cooldown anyone can claim the name", async () => {
    const ana = newUser("Ana");
    const site = uniqueName("old");
    await claim(ana, site, PUBLIC);
    await api("DELETE", `/sites/${site}`, { token: ana.token });
    expect((await claim(newUser("Ben"), site, PUBLIC)).status).toBe(201);
  });
});

describeProfile("many-claims", "site limit after deletion", () => {
  test("M1-OWN-006 deleting one of 20 sites makes room for a new one", async () => {
    const ana = newUser("Ana");
    const names = Array.from({ length: 20 }, () => uniqueName("s"));
    for (const n of names)
      expect((await claim(ana, n, PUBLIC)).status).toBe(201);
    expect((await claim(ana, uniqueName("x"), PUBLIC)).status).toBe(403);
    expect(
      (await api("DELETE", `/sites/${names[3]}`, { token: ana.token })).status,
    ).toBe(204);
    expect((await claim(ana, uniqueName("x"), PUBLIC)).status).toBe(201);
  });
});
