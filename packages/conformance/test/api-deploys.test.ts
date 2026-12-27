import { expect, test } from "vitest";
import { either, onAws } from "../src/config.js";
import { newUser, uniqueName, type TestUser } from "../src/admin.js";
import { api, upload } from "../src/api.js";
import {
  claim,
  createAndUpload,
  createDeploy,
  deploySite,
  entry,
  finalize,
  sha,
  type DeployJson,
  PUBLIC,
} from "../src/deploy.js";
import { edgeGet } from "../src/edge.js";
import { describeProfile } from "../src/profiles.js";

async function freshSite(): Promise<{ ana: TestUser; site: string }> {
  const ana = newUser("Ana");
  const site = uniqueName("dep");
  expect((await claim(ana, site, PUBLIC)).status).toBe(201);
  return { ana, site };
}
const getDeploy = async (ana: TestUser, site: string, id: string) =>
  (
    await api<DeployJson>("GET", `/sites/${site}/deploys/${id}`, {
      token: ana.token,
    })
  ).body;

describeProfile("default", "deploys", () => {
  test("M1-DEPLOY-001 create, upload and finalize serve both files with their exact bytes", async () => {
    const { ana, site } = await freshSite();
    const created = await createAndUpload(ana, site, {
      "index.html": "<h1>one</h1>",
      "app.js": "console.log(1)",
    });
    const fin = await finalize(ana, site, created.id);
    expect(fin.status).toBe(200);
    expect(fin.body.status).toBe("finalized");
    expect(
      (await api("GET", `/sites/${site}`, { token: ana.token })).body
        .liveDeployId,
    ).toBe(created.id);
    expect((await edgeGet(site, "/index.html")).text).toBe("<h1>one</h1>");
    expect((await edgeGet(site, "/app.js")).text).toBe("console.log(1)");
  });

  test("M1-DEPLOY-002 two paths sharing a hash need one upload", async () => {
    const { ana, site } = await freshSite();
    const res = await createDeploy(ana, site, [
      entry("a.txt", "same"),
      entry("b/c.txt", "same"),
    ]);
    expect(res.body.uploads!.map((u) => u.hash)).toEqual([sha("same")]);
  });

  test("M1-DEPLOY-003 deploying the live manifest again needs no uploads", async () => {
    const { ana, site } = await freshSite();
    const files = { "index.html": "v1", "app.js": "js" };
    await deploySite(ana, site, files);
    const again = await createAndUpload(ana, site, files);
    expect(again.uploads).toEqual([]);
    expect((await finalize(ana, site, again.id)).status).toBe(200);
  });

  test("M1-DEPLOY-004 and M1-DEPLOY-005 only new hashes upload; the new set is served exactly", async () => {
    const { ana, site } = await freshSite();
    await deploySite(ana, site, { "a.txt": "A", "b.txt": "B1", "c.txt": "C" });
    const created = await createAndUpload(ana, site, {
      "a.txt": "A",
      "b.txt": "B2",
      "d.txt": "D",
    });
    expect(created.uploads!.map((u) => u.hash).sort()).toEqual(
      [sha("B2"), sha("D")].sort(),
    );
    expect((await finalize(ana, site, created.id)).status).toBe(200);
    expect((await edgeGet(site, "/a.txt")).text).toBe("A");
    expect((await edgeGet(site, "/b.txt")).text).toBe("B2");
    expect((await edgeGet(site, "/d.txt")).text).toBe("D");
    expect((await edgeGet(site, "/c.txt")).status).toBe(404);
  });

  test("M1-DEPLOY-006 a rename needs no upload", async () => {
    const { ana, site } = await freshSite();
    await deploySite(ana, site, { "a.txt": "content" });
    const created = await createAndUpload(ana, site, { "b.txt": "content" });
    expect(created.uploads).toEqual([]);
    await finalize(ana, site, created.id);
    expect((await edgeGet(site, "/b.txt")).text).toBe("content");
    expect((await edgeGet(site, "/a.txt")).status).toBe(404);
  });

  test("M1-DEPLOY-007 and M1-DEPLOY-008 a missing blob blocks finalize until it is uploaded", async () => {
    const { ana, site } = await freshSite();
    await deploySite(ana, site, { "index.html": "old" });
    const created = await createDeploy(ana, site, [
      entry("index.html", "new"),
      entry("x.js", "x"),
    ]);
    await upload(
      created.body.uploads!.find((u) => u.hash === sha("new"))!,
      "new",
    );
    const res = await finalize(ana, site, created.body.id);
    expect(res.status).toBe(409);
    expect((res.body as any).error.code).toBe("deploy_incomplete");
    expect((res.body as any).error.details.missing).toEqual([sha("x")]);
    expect((await getDeploy(ana, site, created.body.id)).status).toBe(
      "pending",
    );
    expect((await edgeGet(site, "/")).text).toBe("old");
    await upload(
      created.body.uploads!.find((u) => u.hash === sha("x"))!,
      "x",
    );
    expect((await finalize(ana, site, created.body.id)).status).toBe(200);
    expect((await edgeGet(site, "/")).text).toBe("new");
  });

  test("M1-DEPLOY-009 finalizing a finalized deploy answers 200 with the same deploy", async () => {
    const { ana, site } = await freshSite();
    const fin = await deploySite(ana, site, { "index.html": "v1" });
    const again = await finalize(ana, site, fin.id);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(fin);
  });

  test("M1-DEPLOY-010 a newer deploy supersedes the pending one", async () => {
    const { ana, site } = await freshSite();
    const p1 = await createDeploy(ana, site, [entry("a.txt", "one")]);
    await createDeploy(ana, site, [entry("a.txt", "two")]);
    expect((await getDeploy(ana, site, p1.body.id)).status).toBe("superseded");
    const late = await upload(p1.body.uploads![0]!, "one");
    // S3 cannot know the deploy was superseded: the upload may succeed.
    expect([late.status, late.body?.error.code]).toEqual(
      either([410, "upload_expired"], [200, undefined]),
    );
    const res = await finalize(ana, site, p1.body.id);
    expect(res.status).toBe(409);
    expect((res.body as any).error.code).toBe("deploy_not_pending");
    expect((await edgeGet(site, "/a.txt")).status).toBe(404);
  });

  test("M1-DEPLOY-012 two concurrent finalize calls both answer 200; the deploy appears once", async () => {
    const { ana, site } = await freshSite();
    const created = await createAndUpload(ana, site, { "index.html": "x" });
    const [a, b] = await Promise.all([
      finalize(ana, site, created.id),
      finalize(ana, site, created.id),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const list = await api("GET", `/sites/${site}/deploys`, {
      token: ana.token,
    });
    expect(
      list.body.deploys.filter((d: DeployJson) => d.id === created.id),
    ).toHaveLength(1);
  });

  test("M1-DEPLOY-013 the history is newest first with statuses; only D3 is live", async () => {
    const { ana, site } = await freshSite();
    const d1 = await deploySite(ana, site, { "a.txt": "1" });
    const d2 = await createDeploy(ana, site, [entry("a.txt", "2")]);
    const d3 = await deploySite(ana, site, { "a.txt": "3" });
    const list = await api("GET", `/sites/${site}/deploys`, {
      token: ana.token,
    });
    expect(list.body.deploys.map((d: DeployJson) => [d.id, d.status])).toEqual([
      [d3.id, "finalized"],
      [d2.body.id, "superseded"],
      [d1.id, "finalized"],
    ]);
    for (const d of list.body.deploys) expect(d.createdBy).toBe(ana.id);
    expect(
      (await api("GET", `/sites/${site}`, { token: ana.token })).body
        .liveDeployId,
    ).toBe(d3.id);
  });

  test("M1-DEPLOY-014 following nextCursor returns 25 deploys exactly once", async () => {
    const { ana, site } = await freshSite();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++)
      ids.push(
        (await createDeploy(ana, site, [entry("a.txt", `${i}`)])).body.id,
      );
    const seen: string[] = [];
    let cursor: string | undefined;
    let last: { nextCursor?: string } = {};
    do {
      const q = cursor
        ? `?limit=10&cursor=${encodeURIComponent(cursor)}`
        : "?limit=10";
      last = (
        await api("GET", `/sites/${site}/deploys${q}`, { token: ana.token })
      ).body;
      seen.push(
        ...(last as { deploys: DeployJson[] }).deploys.map((d) => d.id),
      );
      cursor = last.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids.reverse());
    expect(last.nextCursor).toBeUndefined();
  });

  test("M1-DEPLOY-015 a deploy of another site answers 404 deploy_not_found", async () => {
    const { ana, site } = await freshSite();
    const other = uniqueName("other");
    await claim(ana, other, PUBLIC);
    const created = await createDeploy(ana, other, [entry("a.txt", "a")]);
    const get = await api("GET", `/sites/${site}/deploys/${created.body.id}`, {
      token: ana.token,
    });
    expect(get.status).toBe(404);
    expect(get.body.error.code).toBe("deploy_not_found");
    const fin = await finalize(ana, site, created.body.id);
    expect((fin.body as any).error.code).toBe("deploy_not_found");
  });

  test("M1-DEPLOY-016 a duplicate path answers 400 duplicate_path naming it", async () => {
    const { ana, site } = await freshSite();
    const res = await createDeploy(ana, site, [
      entry("a.txt", "1"),
      entry("a.txt", "2"),
    ]);
    expect(res.status).toBe(400);
    expect((res.body as any).error).toMatchObject({
      code: "duplicate_path",
      details: { path: "a.txt" },
    });
  });

  test("M1-DEPLOY-017 an empty files array answers 400 invalid_request", async () => {
    const { ana, site } = await freshSite();
    const res = await createDeploy(ana, site, []);
    expect(res.status).toBe(400);
    expect((res.body as any).error.code).toBe("invalid_request");
  });

  test("M1-DEPLOY-018 an uppercase, short or non-hex hash answers 400 invalid_request", async () => {
    const { ana, site } = await freshSite();
    const good = sha("x");
    for (const hash of [
      good.toUpperCase(),
      good.slice(1),
      `${good.slice(1)}z`,
    ]) {
      const res = await createDeploy(ana, site, [
        { path: "a.txt", hash, size: 1 },
      ]);
      expect(res.status).toBe(400);
      expect((res.body as any).error.code).toBe("invalid_request");
    }
  });

  test.skipIf(onAws)(
    "M1-DEPLOY-019 a client reading during finalize always gets one version, never a 404",
    async () => {
      const { ana, site } = await freshSite();
      await deploySite(ana, site, {
        "index.html": "v0 html",
        "app.js": "v0 js",
      });
      let stop = false;
      const problems: string[] = [];
      let pairs = 0;
      const reader = (async () => {
        while (!stop) {
          const [html, js] = await Promise.all([
            edgeGet(site, "/index.html"),
            edgeGet(site, "/app.js"),
          ]);
          if (html.status !== 200 || js.status !== 200)
            problems.push(`${html.status} ${js.status}`);
          else if (html.text.split(" ")[0] !== js.text.split(" ")[0]) {
            // Two separate requests may straddle a switch: allow only adjacent versions.
            const a = Number(html.text.slice(1).split(" ")[0]);
            const b = Number(js.text.slice(1).split(" ")[0]);
            if (Math.abs(a - b) > 1) problems.push(`${html.text} / ${js.text}`);
          }
          pairs++;
        }
      })();
      for (let v = 1; v <= 6; v++)
        await deploySite(ana, site, {
          "index.html": `v${v} html`,
          "app.js": `v${v} js`,
        });
      stop = true;
      await reader;
      expect(problems).toEqual([]);
      expect(pairs).toBeGreaterThan(5);
    },
  );
});

describeProfile("tight", "deploy expiry (TTL 5 seconds)", () => {
  test("M1-DEPLOY-011 an expired pending deploy answers 409 deploy_not_pending and reads as expired", async () => {
    const { ana, site } = await freshSite();
    const created = await createAndUpload(ana, site, { "index.html": "late" });
    await new Promise((r) => setTimeout(r, 6000));
    const res = await finalize(ana, site, created.id);
    expect(res.status).toBe(409);
    expect((res.body as any).error.code).toBe("deploy_not_pending");
    expect((await getDeploy(ana, site, created.id)).status).toBe("expired");
  });
});
