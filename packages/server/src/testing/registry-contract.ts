import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import type { DeployRecord, Registry, SiteFile, User } from "../ports.js";
import { InvalidCursorError } from "../registry-errors.js";

/**
 * Behavior every `Registry` implementation must have. Run it from an
 * adapter's tests with a factory that returns an empty registry.
 */
export function describeRegistryContract(
  name: string,
  makeRegistry: () => Promise<Registry>,
): void {
  const T0 = new Date("2027-01-10T15:00:00.000Z");
  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const days = (n: number) => n * 24 * 60 * 60;
  const claimOpts = (now = T0, maxSites = 20) =>
    ({ now, maxSites, visibility: "public" }) as const;

  const ana: User = { id: "usr_ana", name: "Ana", email: "ana@example.com" };
  const ben: User = { id: "usr_ben", name: "Ben", email: "ben@example.com" };

  const files: SiteFile[] = [
    { path: "index.html", hash: "a".repeat(64), size: 10 },
    { path: "app.js", hash: "b".repeat(64), size: 20 },
  ];
  let deployCounter = 0;
  const newDeploy = (
    site: string,
    now = T0,
    overrides: Partial<DeployRecord> = {},
  ): Omit<DeployRecord, "status" | "finalizedAt"> => ({
    id: `dep_${String(++deployCounter).padStart(6, "0")}_${randomBytes(3).toString("hex")}`,
    site,
    createdBy: ana.id,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
    files,
    ...overrides,
  });

  describe(`Registry contract: ${name}`, () => {
    let registry: Registry;

    beforeEach(async () => {
      registry = await makeRegistry();
      await registry.createUser({ ...ana, createdAt: T0.toISOString() });
      await registry.createUser({ ...ben, createdAt: T0.toISOString() });
    });

    test("ping resolves", async () => {
      await expect(registry.ping()).resolves.toBeUndefined();
    });

    describe("users", () => {
      test("emails are unique, compared case-insensitively", async () => {
        const result = await registry.createUser({
          id: "usr_other",
          name: "Other Ana",
          email: "ANA@Example.com",
          createdAt: T0.toISOString(),
        });
        expect(result).toEqual({ kind: "email_taken" });
        expect(await registry.findUserByEmail("Ana@EXAMPLE.com")).toMatchObject(
          ana,
        );
        expect(await registry.findUserByEmail("nobody@example.com")).toBeNull();
      });

      test("listUsers returns every user", async () => {
        const users = await registry.listUsers();
        expect(users.map((u) => u.id).sort()).toEqual([ana.id, ben.id]);
      });
    });

    describe("access tokens", () => {
      const hash = (token: string) =>
        createHash("sha256").update(token).digest("hex");

      test("a token resolves to its user until it is revoked", async () => {
        const tokenHash = hash("ds_pat_ana");
        await registry.createAccessToken({
          id: "tok_1",
          userId: ana.id,
          tokenHash,
          label: "laptop",
          createdAt: T0.toISOString(),
        });
        expect(
          await registry.findUserByTokenHash(tokenHash, { now: at(10) }),
        ).toMatchObject(ana);
        expect(
          await registry.findUserByTokenHash(hash("never-issued"), {
            now: at(10),
          }),
        ).toBeNull();

        const [listed] = await registry.listAccessTokens(ana.id);
        expect(listed).toMatchObject({
          id: "tok_1",
          userId: ana.id,
          label: "laptop",
          revokedAt: null,
        });
        expect(listed!.lastUsedAt).not.toBeNull();

        expect(await registry.revokeAccessToken("tok_1", { now: at(20) })).toBe(
          true,
        );
        expect(
          await registry.findUserByTokenHash(tokenHash, { now: at(30) }),
        ).toBeNull();
        expect(await registry.revokeAccessToken("tok_1", { now: at(40) })).toBe(
          true,
        );
        const [revoked] = await registry.listAccessTokens(ana.id);
        expect(new Date(revoked!.revokedAt!).getTime()).toBe(at(20).getTime());
        expect(
          await registry.revokeAccessToken("tok_missing", { now: at(40) }),
        ).toBe(false);
      });

      test("listAccessTokens lists only the user's tokens", async () => {
        await registry.createAccessToken({
          id: "tok_a",
          userId: ana.id,
          tokenHash: hash("a"),
          label: null,
          createdAt: T0.toISOString(),
        });
        await registry.createAccessToken({
          id: "tok_b",
          userId: ben.id,
          tokenHash: hash("b"),
          label: null,
          createdAt: T0.toISOString(),
        });
        expect(
          (await registry.listAccessTokens(ana.id)).map((t) => t.id),
        ).toEqual(["tok_a"]);
      });
    });

    describe("claiming", () => {
      test("a free name is created with no live deploy", async () => {
        const result = await registry.claimSite("my-site", ana.id, claimOpts());
        expect(result.kind).toBe("created");
        if (result.kind !== "created") return;
        expect(result.site).toMatchObject({
          name: "my-site",
          ownerId: ana.id,
          visibility: "public",
          liveDeployId: null,
          lastDeployedAt: null,
        });
        expect(new Date(result.site.createdAt).getTime()).toBe(T0.getTime());
        expect(await registry.getSite("my-site")).toEqual(result.site);
      });

      test("claiming one's own name again is idempotent", async () => {
        await registry.claimSite("my-site", ana.id, claimOpts());
        const again = await registry.claimSite(
          "my-site",
          ana.id,
          claimOpts(at(5)),
        );
        expect(again.kind).toBe("existing");
        expect(await registry.listSitesByOwner(ana.id)).toHaveLength(1);
      });

      test("another user's name is taken", async () => {
        await registry.claimSite("shared-name", ana.id, claimOpts());
        expect(
          await registry.claimSite("shared-name", ben.id, claimOpts()),
        ).toEqual({ kind: "taken" });
      });

      test("the site limit applies to new names but not to names one already owns", async () => {
        await registry.claimSite("site-one", ana.id, claimOpts(T0, 2));
        await registry.claimSite("site-two", ana.id, claimOpts(T0, 2));
        expect(
          await registry.claimSite("site-three", ana.id, claimOpts(T0, 2)),
        ).toEqual({ kind: "limit_reached" });
        expect(
          (await registry.claimSite("site-two", ana.id, claimOpts(T0, 2))).kind,
        ).toBe("existing");
      });

      test("M1-NAME-007 concurrent claims of a free name create it exactly once", async () => {
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            registry.claimSite(
              "race-name",
              i % 2 === 0 ? ana.id : ben.id,
              claimOpts(),
            ),
          ),
        );
        const created = results.filter((r) => r.kind === "created");
        expect(created).toHaveLength(1);
        const winner =
          created[0]!.kind === "created" ? created[0]!.site.ownerId : "";
        results.forEach((r, i) => {
          if (r.kind === "created") return;
          const claimant = i % 2 === 0 ? ana.id : ben.id;
          expect(r.kind).toBe(claimant === winner ? "existing" : "taken");
        });
      });

      test("concurrent claims of different names never exceed the site limit", async () => {
        const results = await Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            registry.claimSite(`name-${i}`, ana.id, claimOpts(T0, 3)),
          ),
        );
        expect(results.filter((r) => r.kind === "created")).toHaveLength(3);
        expect(await registry.listSitesByOwner(ana.id)).toHaveLength(3);
      });

      test("listSitesByOwner lists only the owner's sites, sorted by name", async () => {
        for (const n of ["zeta", "alpha", "mid-one"])
          await registry.claimSite(n, ana.id, claimOpts());
        for (const n of ["bens-a", "bens-b"])
          await registry.claimSite(n, ben.id, claimOpts());
        expect(
          (await registry.listSitesByOwner(ana.id)).map((s) => s.name),
        ).toEqual(["alpha", "mid-one", "zeta"]);
      });
    });

    describe("deleting", () => {
      test("a deleted site is gone and its name enters a cooldown", async () => {
        await registry.claimSite("gone-site", ana.id, claimOpts());
        expect(
          await registry.deleteSite("gone-site", {
            now: at(10),
            cooldownUntil: at(10 + days(30)),
          }),
        ).toBe(true);
        expect(await registry.getSite("gone-site")).toBeNull();
        expect(await registry.listSitesByOwner(ana.id)).toEqual([]);
        expect(
          await registry.deleteSite("gone-site", {
            now: at(11),
            cooldownUntil: at(11 + days(30)),
          }),
        ).toBe(false);

        expect(
          await registry.claimSite("gone-site", ben.id, claimOpts(at(20))),
        ).toEqual({ kind: "cooldown" });
        expect(
          (await registry.claimSite("gone-site", ana.id, claimOpts(at(30))))
            .kind,
        ).toBe("created");
      });

      test("after the cooldown anyone can claim the name", async () => {
        await registry.claimSite("old-site", ana.id, claimOpts());
        await registry.deleteSite("old-site", {
          now: at(10),
          cooldownUntil: at(10 + days(30)),
        });
        expect(
          (
            await registry.claimSite(
              "old-site",
              ben.id,
              claimOpts(at(11 + days(30))),
            )
          ).kind,
        ).toBe("created");
      });

      test("a cooldown that ends at once lets anyone claim", async () => {
        await registry.claimSite("zero-site", ana.id, claimOpts());
        await registry.deleteSite("zero-site", {
          now: at(10),
          cooldownUntil: at(10),
        });
        expect(
          await registry.claimSite("zero-site", ben.id, claimOpts(at(10))),
        ).toMatchObject({ kind: "created" });
      });

      test("deleting frees a place in the site limit", async () => {
        await registry.claimSite("first-one", ana.id, claimOpts(T0, 1));
        await registry.deleteSite("first-one", {
          now: at(1),
          cooldownUntil: at(1 + days(30)),
        });
        expect(
          (await registry.claimSite("second-one", ana.id, claimOpts(at(2), 1)))
            .kind,
        ).toBe("created");
      });

      test("a reclaimed name does not show the old site's deploys", async () => {
        await registry.claimSite("reborn", ana.id, claimOpts());
        const old = await registry.createDeploy(newDeploy("reborn"));
        await registry.deleteSite("reborn", {
          now: at(10),
          cooldownUntil: at(10 + days(30)),
        });
        expect(
          await registry.finalizeDeploy("reborn", old!.deploy.id, {
            now: at(11),
          }),
        ).toBeNull();
        await registry.claimSite("reborn", ana.id, claimOpts(at(20)));
        expect(await registry.getDeploy("reborn", old!.deploy.id)).toBeNull();
        expect(
          (await registry.listDeploys("reborn", { limit: 10 })).deploys,
        ).toEqual([]);
      });
    });

    describe("deploys", () => {
      beforeEach(async () => {
        await registry.claimSite("my-site", ana.id, claimOpts());
        await registry.claimSite("other-site", ana.id, claimOpts());
      });

      test("a new deploy is pending and keeps its manifest", async () => {
        const record = newDeploy("my-site");
        const created = await registry.createDeploy(record);
        expect(created!.superseded).toEqual([]);
        expect(created!.deploy).toMatchObject({
          id: record.id,
          site: "my-site",
          status: "pending",
          finalizedAt: null,
          createdBy: ana.id,
        });
        const fetched = await registry.getDeploy("my-site", record.id);
        expect(fetched!.files).toEqual(files);
        expect(new Date(fetched!.expiresAt).getTime()).toBe(
          new Date(record.expiresAt).getTime(),
        );
      });

      test("createDeploy answers null for a site that does not exist", async () => {
        expect(
          await registry.createDeploy(newDeploy("no-such-site")),
        ).toBeNull();
      });

      test("a newer deploy supersedes the pending one", async () => {
        const p1 = await registry.createDeploy(newDeploy("my-site"));
        const other = await registry.createDeploy(newDeploy("other-site"));
        const p2 = await registry.createDeploy(newDeploy("my-site", at(5)));
        expect(p2!.superseded).toEqual([p1!.deploy.id]);
        expect(
          (await registry.getDeploy("my-site", p1!.deploy.id))!.status,
        ).toBe("superseded");
        expect(
          (await registry.getDeploy("other-site", other!.deploy.id))!.status,
        ).toBe("pending");
        const finalized = await registry.finalizeDeploy(
          "my-site",
          p1!.deploy.id,
          { now: at(6) },
        );
        expect(finalized!.status).toBe("superseded");
      });

      test("a deploy is only found under its own site", async () => {
        const d = await registry.createDeploy(newDeploy("my-site"));
        expect(await registry.getDeploy("other-site", d!.deploy.id)).toBeNull();
        expect(
          await registry.finalizeDeploy("other-site", d!.deploy.id, {
            now: at(1),
          }),
        ).toBeNull();
      });

      test("finalize makes the deploy live and is idempotent", async () => {
        const d = await registry.createDeploy(newDeploy("my-site"));
        const first = await registry.finalizeDeploy("my-site", d!.deploy.id, {
          now: at(30),
        });
        expect(first!.status).toBe("finalized");
        expect(new Date(first!.finalizedAt!).getTime()).toBe(at(30).getTime());
        const site = await registry.getSite("my-site");
        expect(site!.liveDeployId).toBe(d!.deploy.id);
        expect(new Date(site!.lastDeployedAt!).getTime()).toBe(
          at(30).getTime(),
        );

        const second = await registry.finalizeDeploy("my-site", d!.deploy.id, {
          now: at(60),
        });
        expect(second).toEqual(first);
        expect((await registry.getSite("my-site"))!.lastDeployedAt).toBe(
          site!.lastDeployedAt,
        );
      });

      test("finalizing an older finalized deploy does not make it live again", async () => {
        const d1 = await registry.createDeploy(newDeploy("my-site"));
        await registry.finalizeDeploy("my-site", d1!.deploy.id, { now: at(1) });
        const d2 = await registry.createDeploy(newDeploy("my-site", at(2)));
        await registry.finalizeDeploy("my-site", d2!.deploy.id, { now: at(3) });
        await registry.finalizeDeploy("my-site", d1!.deploy.id, { now: at(4) });
        expect((await registry.getSite("my-site"))!.liveDeployId).toBe(
          d2!.deploy.id,
        );
      });

      test("a pending deploy past its expiry becomes expired instead of finalized", async () => {
        const d = await registry.createDeploy(newDeploy("my-site"));
        const result = await registry.finalizeDeploy("my-site", d!.deploy.id, {
          now: at(3600),
        });
        expect(result!.status).toBe("expired");
        expect(
          (await registry.getDeploy("my-site", d!.deploy.id))!.status,
        ).toBe("expired");
        expect((await registry.getSite("my-site"))!.liveDeployId).toBeNull();
      });

      test("M1-DEPLOY-012 concurrent finalize calls make the deploy live once", async () => {
        const d = await registry.createDeploy(newDeploy("my-site"));
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            registry.finalizeDeploy("my-site", d!.deploy.id, {
              now: at(10 + i),
            }),
          ),
        );
        for (const r of results) expect(r!.status).toBe("finalized");
        const finalizedAt = new Set(results.map((r) => r!.finalizedAt));
        expect(finalizedAt.size).toBe(1);
        const { deploys } = await registry.listDeploys("my-site", {
          limit: 100,
        });
        expect(deploys.filter((x) => x.id === d!.deploy.id)).toHaveLength(1);
        expect((await registry.getSite("my-site"))!.liveDeployId).toBe(
          d!.deploy.id,
        );
      });

      test("concurrent creates leave at most one pending deploy", async () => {
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            registry.createDeploy(newDeploy("my-site", at(i))),
          ),
        );
        const { deploys } = await registry.listDeploys("my-site", {
          limit: 100,
        });
        expect(deploys).toHaveLength(6);
        expect(deploys.filter((x) => x.status === "pending")).toHaveLength(1);
      });

      test("deleting a site expires its pending deploy", async () => {
        const d = await registry.createDeploy(newDeploy("my-site"));
        await registry.deleteSite("my-site", {
          now: at(1),
          cooldownUntil: at(1 + days(30)),
        });
        expect(await registry.getDeploy("my-site", d!.deploy.id)).toBeNull();
        await registry.claimSite("my-site", ana.id, claimOpts(at(2)));
        expect(
          await registry.finalizeDeploy("my-site", d!.deploy.id, {
            now: at(3),
          }),
        ).toBeNull();
      });

      test("listDeploys pages newest first through every deploy exactly once", async () => {
        const ids: string[] = [];
        for (let i = 0; i < 25; i++) {
          const d = await registry.createDeploy(newDeploy("my-site", at(i)));
          ids.push(d!.deploy.id);
        }
        await registry.createDeploy(newDeploy("other-site", at(100)));
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await registry.listDeploys("my-site", {
            limit: 10,
            cursor,
          });
          seen.push(...page.deploys.map((d) => d.id));
          cursor = page.nextCursor;
          pages++;
        } while (cursor && pages < 10);
        expect(pages).toBe(3);
        expect(seen).toEqual([...ids].reverse());
      });

      test("listDeploys has no nextCursor when the page is exactly full and last", async () => {
        for (let i = 0; i < 10; i++)
          await registry.createDeploy(newDeploy("my-site", at(i)));
        const page = await registry.listDeploys("my-site", { limit: 10 });
        expect(page.deploys).toHaveLength(10);
        expect(page.nextCursor).toBeUndefined();
      });

      test("listDeploys rejects a cursor it did not issue", async () => {
        await expect(
          registry.listDeploys("my-site", {
            limit: 10,
            cursor: "not-a-cursor",
          }),
        ).rejects.toBeInstanceOf(InvalidCursorError);
      });
    });

    describe("rate limits", () => {
      test("counts hits per key within a fixed window", async () => {
        const opts = (s: number) => ({ now: at(s), windowSeconds: 3600 });
        expect(await registry.hitRateLimit("claim:usr_ana", opts(0))).toBe(1);
        expect(await registry.hitRateLimit("claim:usr_ana", opts(10))).toBe(2);
        expect(await registry.hitRateLimit("claim:usr_ben", opts(10))).toBe(1);
        expect(await registry.hitRateLimit("claim:usr_ana", opts(3600))).toBe(
          1,
        );
      });

      test("concurrent hits are all counted", async () => {
        const counts = await Promise.all(
          Array.from({ length: 20 }, () =>
            registry.hitRateLimit("req:tok", { now: T0, windowSeconds: 60 }),
          ),
        );
        expect([...counts].sort((a, b) => a - b)).toEqual(
          Array.from({ length: 20 }, (_, i) => i + 1),
        );
      });
    });
  });
}
