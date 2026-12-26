import { beforeAll, expect, test } from "vitest";
import { uniqueName } from "../src/admin.js";
import { api } from "../src/api.js";
import { apiOrigin, Browser } from "../src/browser.js";
import { sha } from "../src/deploy.js";
import {
  adminCommand,
  cast,
  invite,
  liveSite,
  readyFile,
  signUp,
  siteToken,
  type Person,
} from "../src/people.js";
import { describeProfile } from "../src/profiles.js";

const docs = (site: string, collection: string) =>
  `/sites/${site}/collections/${collection}/documents`;

describeProfile("small", "small data limits", () => {
  let ana: Person;
  let ben: Person;
  let dee: Person;

  beforeAll(async () => {
    ({ ana, ben, dee } = await cast());
  });

  test("M2-DB-011 the sixth document of a site is refused until one is deleted", async () => {
    // Writes are limited to 5 per minute per user and site in this profile,
    // so three people share the six documents.
    const site = await liveSite(ana, "private");
    await invite(ana, site, ben.email);
    await invite(ana, site, dee.email);
    const benToken = await siteToken(ben, site);
    const deeToken = await siteToken(dee, site);
    const create = (token: string, data: object) =>
      api("POST", docs(site, "c"), { token, body: { data } });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push((await create(ana.token, { i })).body.id);
    for (let i = 3; i < 5; i++)
      expect((await create(benToken, { i })).status).toBe(201);
    const sixth = await create(deeToken, { i: 6 });
    expect(sixth.status).toBe(403);
    expect(sixth.body.error.code).toBe("document_limit_reached");
    expect(
      (
        await api("DELETE", `${docs(site, "c")}/${ids[0]}`, {
          token: ana.token,
        })
      ).status,
    ).toBe(204);
    expect((await create(deeToken, { again: true })).status).toBe(201);
  });

  test("M2-DB-012 a third collection is refused; the first two still take documents", async () => {
    const site = await liveSite(ana, "private");
    for (const collection of ["one", "two"])
      expect(
        (
          await api("POST", docs(site, collection), {
            token: ana.token,
            body: { data: {} },
          })
        ).status,
      ).toBe(201);
    const third = await api("POST", docs(site, "three"), {
      token: ana.token,
      body: { data: {} },
    });
    expect(third.status).toBe(403);
    expect(third.body.error.code).toBe("collection_limit_reached");
    expect(
      (
        await api("POST", docs(site, "one"), {
          token: ana.token,
          body: { data: {} },
        })
      ).status,
    ).toBe(201);
  });

  test("M2-DB-013 the sixth write in a minute is rate limited for that user only", async () => {
    const site = await liveSite(ana, "private");
    await invite(ana, site, ben.email);
    const token = await siteToken(ben, site);
    // One create and four patches: the site holds at most 5 documents here.
    const doc = await api("POST", docs(site, "w"), {
      token,
      body: { data: { i: 0 } },
    });
    expect(doc.status).toBe(201);
    const patch = (i: number) =>
      api("PATCH", `${docs(site, "w")}/${doc.body.id}`, {
        token,
        body: { data: { i } },
      });
    for (let i = 1; i < 5; i++) expect((await patch(i)).status).toBe(200);
    const sixth = await patch(6);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe("rate_limited");
    expect(sixth.headers.get("retry-after")).toMatch(/^\d+$/);
    const anas = await api("POST", docs(site, "w"), {
      token: ana.token,
      body: { data: { owner: true } },
    });
    expect(anas.status).toBe(201);
  });

  test("M2-FILES-005 a site's upload bytes include pending files", async () => {
    const site = await liveSite(ana, "private");
    const file = (name: string) =>
      api("POST", `/sites/${site}/files`, {
        token: ana.token,
        body: {
          name,
          size: 600,
          contentType: "application/octet-stream",
          sha256: sha(Buffer.alloc(600)),
        },
      });
    expect((await file("a.bin")).status).toBe(201);
    const over = await file("b.bin");
    expect(over.status).toBe(403);
    expect(over.body.error.code).toBe("upload_quota_exceeded");
    expect(over.body.error.details.limit).toBe("maxSiteUploadBytes");
  });
});

describeProfile("publishing", "open publishing", () => {
  test("M2-ACCT-011 with DROPSITE_PUBLISHERS=all a signed-up user can publish", async () => {
    const cid = await signUp("Cid", { verified: false, publisher: false });
    const me = await api("GET", "/me", { token: cid.token });
    expect(me.body.canPublish).toBe(true);
    const claimed = await api("POST", "/sites", {
      token: cid.token,
      body: { name: uniqueName("cid") },
    });
    expect(claimed.status).toBe(201);
  });

  test("M2-FILES-005 a site with DROPSITE_MAX_FILES_PER_SITE=1 refuses a second file", async () => {
    const ana = await signUp("Ana");
    const site = await liveSite(ana, "private");
    await readyFile(ana.token, site, "one.txt", "1", "text/plain");
    const over = await api("POST", `/sites/${site}/files`, {
      token: ana.token,
      body: {
        name: "two.txt",
        size: 1,
        contentType: "text/plain",
        sha256: sha("2"),
      },
    });
    expect(over.status).toBe(403);
    expect(over.body.error.code).toBe("upload_quota_exceeded");
    expect(over.body.error.details.limit).toBe("maxFilesPerSite");
  });
});

describeProfile("closed", "closed sign-up", () => {
  test("M2-ACCT-002 with sign-up closed there is no sign-up page, link or user", async () => {
    const browser = new Browser();
    expect((await browser.request(`${apiOrigin}/signup`)).status).toBe(404);
    const login = await browser.request(`${apiOrigin}/login`);
    expect(login.text).not.toContain("/signup");
    const email = `${uniqueName("closed")}@example.com`;
    const posted = await browser.postForm(
      "/signup",
      { name: "Cid", email, password: "0123456789", next: "/" },
      { follow: false },
    );
    expect(posted.first.status).toBe(404);
    expect(() =>
      adminCommand(`tokens create --email ${email} --label check`),
    ).toThrow();
  });
});
