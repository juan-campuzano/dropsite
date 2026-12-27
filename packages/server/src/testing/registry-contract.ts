import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, test } from "vitest";
import type { DeployRecord, Registry, SiteFile } from "../ports.js";
import { InvalidCursorError } from "../registry-errors.js";

/**
 * Behavior every `Registry` implementation must have. Run it from an
 * adapter's tests with a factory that returns an empty registry. Users live
 * in the `Auth` adapter; `seedUser` adds the rows an implementation needs
 * for a user id (for example the users table that db-postgres refers to).
 */
export function describeRegistryContract(
  name: string,
  makeRegistry: () => Promise<Registry>,
  seedUser: (
    registry: Registry,
    user: { id: string; name: string; email: string },
  ) => Promise<void> = async () => {},
): void {
  const T0 = new Date("2027-01-10T15:00:00.000Z");
  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const days = (n: number) => n * 24 * 60 * 60;
  const claimOpts = (now = T0, maxSites = 20) =>
    ({ now, maxSites, visibility: "public" }) as const;

  const ana = { id: "usr_ana", name: "Ana", email: "ana@example.com" };
  const ben = { id: "usr_ben", name: "Ben", email: "ben@example.com" };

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
      await seedUser(registry, ana);
      await seedUser(registry, ben);
    });

    test("ping resolves", async () => {
      await expect(registry.ping()).resolves.toBeUndefined();
    });

    describe("access tokens", () => {
      const hash = (token: string) =>
        createHash("sha256").update(token).digest("hex");

      test("a token is found until it is revoked", async () => {
        const tokenHash = hash("ds_pat_ana");
        await registry.createAccessToken({
          id: "tok_1",
          userId: ana.id,
          tokenHash,
          label: "laptop",
          createdAt: T0.toISOString(),
        });
        expect(
          await registry.findAccessToken(tokenHash, {
            now: at(10),
            cliIdleDays: 90,
          }),
        ).toMatchObject({ id: "tok_1", userId: ana.id, kind: "pat" });
        expect(
          await registry.findAccessToken(hash("never-issued"), {
            now: at(10),
            cliIdleDays: 90,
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
          await registry.findAccessToken(tokenHash, {
            now: at(30),
            cliIdleDays: 90,
          }),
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

      test("peeking reads the current window's count without adding a hit", async () => {
        const opts = (s: number) => ({ now: at(s), windowSeconds: 900 });
        expect(await registry.peekRateLimit("signin:ip:x", opts(0))).toBe(0);
        await registry.hitRateLimit("signin:ip:x", opts(0));
        await registry.hitRateLimit("signin:ip:x", opts(1));
        expect(await registry.peekRateLimit("signin:ip:x", opts(2))).toBe(2);
        expect(await registry.peekRateLimit("signin:ip:x", opts(3))).toBe(2);
        expect(await registry.peekRateLimit("signin:ip:x", opts(900))).toBe(0);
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
    describe("milestone 2: sites", () => {
      test("each claim of a name gets a new incarnation id", async () => {
        const first = await registry.claimSite("inc-site", ana.id, claimOpts());
        if (first.kind !== "created") throw new Error("claim failed");
        expect(first.site.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        await registry.deleteSite("inc-site", { now: T0, cooldownUntil: T0 });
        const second = await registry.claimSite(
          "inc-site",
          ana.id,
          claimOpts(at(1)),
        );
        if (second.kind !== "created") throw new Error("claim failed");
        expect(second.site.id).not.toBe(first.site.id);
      });

      test("claims keep the visibility asked for, and setSiteVisibility changes it", async () => {
        const result = await registry.claimSite("vis-site", ana.id, {
          now: T0,
          maxSites: 20,
          visibility: "private",
        });
        if (result.kind !== "created") throw new Error("claim failed");
        expect(result.site.visibility).toBe("private");
        const updated = await registry.setSiteVisibility(
          "vis-site",
          "signed-in",
        );
        expect(updated).toMatchObject({
          name: "vis-site",
          visibility: "signed-in",
        });
        expect((await registry.getSite("vis-site"))?.visibility).toBe(
          "signed-in",
        );
        expect(
          await registry.setSiteVisibility("no-site", "public"),
        ).toBeNull();
      });
    });

    describe("milestone 2: account tokens", () => {
      const hash = (token: string) =>
        createHash("sha256").update(token).digest("hex");
      const token = (id: string, kind: "pat" | "cli", userId = ana.id) => ({
        id,
        userId,
        tokenHash: hash(id),
        label: id,
        kind,
        createdAt: T0.toISOString(),
        expiresAt: kind === "cli" ? at(days(90)).toISOString() : null,
      });

      test("findAccessToken returns the token with its kind and records the use", async () => {
        await registry.createAccountToken(token("tok_pat", "pat"));
        const found = await registry.findAccessToken(hash("tok_pat"), {
          now: at(5),
          cliIdleDays: 90,
        });
        expect(found).toMatchObject({
          id: "tok_pat",
          kind: "pat",
          userId: ana.id,
          expiresAt: null,
        });
        expect(found?.lastUsedAt).not.toBeNull();
        expect(
          await registry.findAccessToken(hash("nope"), {
            now: T0,
            cliIdleDays: 90,
          }),
        ).toBeNull();
      });

      test("M2-TOKEN-006 a CLI token stops working after 90 days without use, and use extends it", async () => {
        await registry.createAccountToken(token("tok_cli", "cli"));
        const used = await registry.findAccessToken(hash("tok_cli"), {
          now: at(days(80)),
          cliIdleDays: 90,
        });
        expect(used?.expiresAt).toBe(at(days(170)).toISOString());
        expect(
          await registry.findAccessToken(hash("tok_cli"), {
            now: at(days(169)),
            cliIdleDays: 90,
          }),
        ).not.toBeNull();
        expect(
          await registry.findAccessToken(hash("tok_cli"), {
            now: at(days(169 + 91)),
            cliIdleDays: 90,
          }),
        ).toBeNull();
      });

      test("list, count and revoke only the user's unrevoked tokens", async () => {
        await registry.createAccountToken(token("tok_1", "pat"));
        await registry.createAccountToken(token("tok_2", "cli"));
        await registry.createAccountToken(token("tok_3", "pat", ben.id));
        expect(
          (await registry.listAccountTokens(ana.id)).map((t) => t.id),
        ).toEqual(["tok_1", "tok_2"]);
        expect(
          await registry.countActiveAccountTokens(ana.id, { now: T0 }),
        ).toBe(2);
        expect(
          await registry.revokeAccountToken(ben.id, "tok_1", { now: T0 }),
        ).toBe(false);
        expect(
          await registry.revokeAccountToken(ana.id, "tok_1", { now: T0 }),
        ).toBe(true);
        expect(
          await registry.revokeAccountToken(ana.id, "tok_1", { now: T0 }),
        ).toBe(false);
        expect(
          (await registry.listAccountTokens(ana.id)).map((t) => t.id),
        ).toEqual(["tok_2"]);
        expect(
          await registry.countActiveAccountTokens(ana.id, {
            now: at(days(91)),
          }),
        ).toBe(0);
        expect(
          await registry.findAccessToken(hash("tok_1"), {
            now: at(1),
            cliIdleDays: 90,
          }),
        ).toBeNull();
      });
    });

    describe("milestone 2: invites and consents", () => {
      const siteId = async (name: string) => {
        const result = await registry.claimSite(name, ana.id, claimOpts());
        if (result.kind !== "created") throw new Error("claim failed");
        return result.site.id;
      };

      test("invites are added once, listed by email, removed, and limited", async () => {
        const id = await siteId("inv-site");
        expect(
          await registry.addInvite(id, "ben@example.com", { now: T0, max: 2 }),
        ).toMatchObject({ kind: "created" });
        expect(
          await registry.addInvite(id, "ben@example.com", {
            now: at(1),
            max: 2,
          }),
        ).toMatchObject({
          kind: "existing",
          invite: { email: "ben@example.com", createdAt: T0.toISOString() },
        });
        await registry.addInvite(id, "abe@example.com", { now: T0, max: 2 });
        expect(
          await registry.addInvite(id, "cid@example.com", { now: T0, max: 2 }),
        ).toEqual({ kind: "limit_reached" });
        expect((await registry.listInvites(id)).map((i) => i.email)).toEqual([
          "abe@example.com",
          "ben@example.com",
        ]);
        expect(await registry.isInvited(id, "ben@example.com")).toBe(true);
        expect(await registry.removeInvite(id, "ben@example.com")).toBe(true);
        expect(await registry.removeInvite(id, "ben@example.com")).toBe(false);
        expect(await registry.isInvited(id, "ben@example.com")).toBe(false);
      });

      test("invites and consents belong to one incarnation of a site", async () => {
        const first = await siteId("gone-site");
        await registry.addInvite(first, "ben@example.com", {
          now: T0,
          max: 100,
        });
        await registry.grantConsent(ben.id, first, { now: T0 });
        await registry.deleteSite("gone-site", { now: T0, cooldownUntil: T0 });
        const second = await siteId("gone-site");
        expect(await registry.listInvites(second)).toEqual([]);
        expect(await registry.hasConsent(ben.id, second)).toBe(false);
        expect(await registry.listConsents(ben.id)).toEqual([]);
      });

      test("consents are granted once, listed with the site name, and revoked", async () => {
        const id = await siteId("con-site");
        await registry.grantConsent(ben.id, id, { now: T0 });
        await registry.grantConsent(ben.id, id, { now: at(5) });
        expect(await registry.hasConsent(ben.id, id)).toBe(true);
        expect(await registry.hasConsent(ana.id, id)).toBe(false);
        expect(await registry.listConsents(ben.id)).toEqual([
          { site: "con-site", siteId: id, createdAt: T0.toISOString() },
        ]);
        expect(await registry.revokeConsent(ben.id, id)).toBe(true);
        expect(await registry.revokeConsent(ben.id, id)).toBe(false);
        expect(await registry.hasConsent(ben.id, id)).toBe(false);
      });
    });

    describe("milestone 2: sign-in codes", () => {
      const code = (codeHash: string, expiresAt = at(60)) => ({
        codeHash,
        userId: ben.id,
        siteId: "site_x",
        site: "x-site",
        codeChallenge: "c".repeat(43),
        redirectUri: "http://x-site.apps.localhost:8080/_ds/callback",
        expiresAt: expiresAt.toISOString(),
      });

      test("an authorization code is consumed once", async () => {
        await registry.createAuthorizationCode(code("a".repeat(64)));
        expect(
          await registry.consumeAuthorizationCode("a".repeat(64), {
            now: at(1),
          }),
        ).toEqual(code("a".repeat(64)));
        expect(
          await registry.consumeAuthorizationCode("a".repeat(64), {
            now: at(2),
          }),
        ).toBeNull();
        expect(
          await registry.consumeAuthorizationCode("f".repeat(64), {
            now: at(2),
          }),
        ).toBeNull();
      });

      test("an expired authorization code is refused", async () => {
        await registry.createAuthorizationCode(code("b".repeat(64)));
        expect(
          await registry.consumeAuthorizationCode("b".repeat(64), {
            now: at(60),
          }),
        ).toBeNull();
      });

      test("concurrent redemptions of one code succeed once", async () => {
        await registry.createAuthorizationCode(code("c".repeat(64)));
        const results = await Promise.all(
          Array.from({ length: 8 }, () =>
            registry.consumeAuthorizationCode("c".repeat(64), { now: at(1) }),
          ),
        );
        expect(results.filter((r) => r !== null)).toHaveLength(1);
      });
    });

    describe("milestone 2: device codes", () => {
      const device = (hash: string, userCode: string) => ({
        deviceCodeHash: hash,
        userCode,
        clientName: "dropsite CLI on test",
        createdAt: T0.toISOString(),
        expiresAt: at(600).toISOString(),
        intervalSeconds: 5,
      });

      test("pending, slow down, approve once, then invalid", async () => {
        await registry.createDeviceCode(device("d".repeat(64), "BCDFGHJK"));
        expect(
          await registry.pollDeviceCode("d".repeat(64), { now: at(1) }),
        ).toEqual({ kind: "pending" });
        expect(
          await registry.pollDeviceCode("d".repeat(64), { now: at(2) }),
        ).toEqual({ kind: "slow_down" });
        expect(
          await registry.findDeviceCodeByUserCode("BCDFGHJK", { now: at(3) }),
        ).toMatchObject({
          clientName: "dropsite CLI on test",
        });
        expect(
          await registry.decideDeviceCode(
            "BCDFGHJK",
            { approve: true, userId: ana.id },
            { now: at(3) },
          ),
        ).toBe(true);
        expect(
          await registry.decideDeviceCode(
            "BCDFGHJK",
            { approve: false },
            { now: at(3) },
          ),
        ).toBe(false);
        expect(
          await registry.findDeviceCodeByUserCode("BCDFGHJK", { now: at(3) }),
        ).toBeNull();
        expect(
          await registry.pollDeviceCode("d".repeat(64), { now: at(10) }),
        ).toEqual({
          kind: "approved",
          userId: ana.id,
          clientName: "dropsite CLI on test",
        });
        expect(
          await registry.pollDeviceCode("d".repeat(64), { now: at(20) }),
        ).toEqual({ kind: "invalid" });
      });

      test("expired codes can be deleted", async () => {
        await registry.createDeviceCode(device("a".repeat(64), "BCDFGHJK"));
        // Still within its lifetime: kept, so a poll keeps saying why.
        expect(
          await registry.deleteExpiredDeviceCodes({ before: at(600) }),
        ).toBe(0);
        expect(
          await registry.pollDeviceCode("a".repeat(64), { now: at(600) }),
        ).toEqual({ kind: "expired" });
        expect(
          await registry.deleteExpiredDeviceCodes({ before: at(601) }),
        ).toBe(1);
        expect(
          await registry.pollDeviceCode("a".repeat(64), { now: at(602) }),
        ).toEqual({ kind: "invalid" });
      });

      test("denied and expired codes", async () => {
        await registry.createDeviceCode(device("e".repeat(64), "LMNPQRST"));
        await registry.decideDeviceCode(
          "LMNPQRST",
          { approve: false },
          { now: at(1) },
        );
        expect(
          await registry.pollDeviceCode("e".repeat(64), { now: at(2) }),
        ).toEqual({ kind: "denied" });
        await registry.createDeviceCode(device("f".repeat(64), "VWXZBCDF"));
        expect(
          await registry.pollDeviceCode("f".repeat(64), { now: at(600) }),
        ).toEqual({ kind: "expired" });
        expect(
          await registry.findDeviceCodeByUserCode("VWXZBCDF", { now: at(600) }),
        ).toBeNull();
        expect(
          await registry.decideDeviceCode(
            "VWXZBCDF",
            { approve: true, userId: ana.id },
            { now: at(600) },
          ),
        ).toBe(false);
        expect(
          await registry.pollDeviceCode("0".repeat(64), { now: at(1) }),
        ).toEqual({ kind: "invalid" });
      });
    });

    describe("app codes and archive deploys (milestone 4)", () => {
      const code = (hash: string) => ({
        codeHash: hash.repeat(64),
        userId: ana.id,
        codeChallenge: "c".repeat(43),
        clientName: "Phone",
        expiresAt: new Date(T0.getTime() + 60_000).toISOString(),
      });

      test("an app code is consumed once, and not after it expires", async () => {
        await registry.createAppCode(code("a"), { now: T0 });
        await registry.createAppCode(code("b"), { now: T0 });
        expect(
          await registry.consumeAppCode("a".repeat(64), { now: T0 }),
        ).toEqual(code("a"));
        expect(
          await registry.consumeAppCode("a".repeat(64), { now: T0 }),
        ).toBeNull();
        expect(
          await registry.consumeAppCode("b".repeat(64), {
            now: new Date(T0.getTime() + 60_000),
          }),
        ).toBeNull();
      });

      test("an archive deploy keeps its zip, and takes its files while pending", async () => {
        await registry.claimSite("zip-site", ana.id, claimOpts());
        const archive = { hash: "d".repeat(64), size: 12 };
        const files = [{ path: "index.html", hash: "e".repeat(64), size: 3 }];
        await registry.createDeploy({
          id: "dep_zip",
          site: "zip-site",
          createdBy: ana.id,
          createdAt: T0.toISOString(),
          expiresAt: new Date(T0.getTime() + 60_000).toISOString(),
          files: [],
          archive,
        });
        await registry.setDeployFiles("zip-site", "dep_zip", files);
        expect(await registry.getDeploy("zip-site", "dep_zip")).toMatchObject({
          files,
          archive,
          status: "pending",
        });
        await registry.finalizeDeploy("zip-site", "dep_zip", { now: T0 });
        await registry.setDeployFiles("zip-site", "dep_zip", []);
        expect(
          (await registry.getDeploy("zip-site", "dep_zip"))!.files,
        ).toEqual(files);
      });
    });

    describe("AI switch and usage (milestone 4)", () => {
      const key = { siteId: "site_a", userId: ana.id, day: "2027-01-10" };
      const max = { maxUser: 100, maxInstance: 250 };
      const reserve = (tokens: number, k = key) =>
        registry.reserveAiTokens(k, { tokens, ...max });

      test("a claimed site has AI off until it is switched", async () => {
        await registry.claimSite("ai-site", ana.id, claimOpts());
        expect((await registry.getSite("ai-site"))?.ai).toBe(false);
        expect((await registry.setSiteAi("ai-site", true))?.ai).toBe(true);
        expect((await registry.getSite("ai-site"))?.ai).toBe(true);
        expect(await registry.setSiteAi("no-such-site", true)).toBeNull();
      });

      test("reserves up to each budget and no further", async () => {
        expect(await reserve(60)).toEqual({ kind: "reserved" });
        expect(await reserve(41)).toEqual({ kind: "over", budget: "user" });
        expect(await reserve(40)).toEqual({ kind: "reserved" });
        const ben2 = { ...key, userId: ben.id };
        expect(await reserve(100, ben2)).toEqual({ kind: "reserved" });
        const other = { ...key, siteId: "site_b" };
        expect(await reserve(51, other)).toEqual({
          kind: "over",
          budget: "instance",
        });
        // The refused call counted for nobody.
        expect(await registry.getAiUsage(other)).toEqual({ user: 0, site: 0 });
        expect(await registry.getAiUsage(key)).toEqual({
          user: 100,
          site: 200,
        });
        expect(await reserve(50, other)).toEqual({ kind: "reserved" });
      });

      test("adjusting corrects both counts; days are separate", async () => {
        await reserve(90);
        await registry.adjustAiTokens(key, -70);
        expect(await registry.getAiUsage(key)).toEqual({ user: 20, site: 20 });
        const tomorrow = { ...key, day: "2027-01-11" };
        expect(await reserve(100, tomorrow)).toEqual({ kind: "reserved" });
        await registry.deleteAiUsageBefore("2027-01-11");
        expect(await registry.getAiUsage(key)).toEqual({ user: 0, site: 0 });
        expect(await registry.getAiUsage(tomorrow)).toEqual({
          user: 100,
          site: 100,
        });
      });

      test("concurrent reservations never overdraw", async () => {
        const results = await Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            reserve(30, { ...key, userId: i % 2 ? ana.id : ben.id }),
          ),
        );
        // 100 a user allows 3 calls of 30 each: 6 calls, 180 tokens.
        expect(results.filter((r) => r.kind === "reserved")).toHaveLength(6);
        expect(await registry.getAiUsage(key)).toEqual({ user: 90, site: 180 });
      });
    });

    test("the realtime epoch rises exactly when someone may lose access", async () => {
      const claimed = await registry.claimSite(
        "epoch-site",
        ana.id,
        claimOpts(),
      );
      if (claimed.kind !== "created") throw new Error(claimed.kind);
      const { id } = claimed.site;
      expect(claimed.site.realtimeEpoch).toBe(0);
      const epoch = async () =>
        (await registry.getSite("epoch-site"))!.realtimeEpoch;

      await registry.setSiteVisibility("epoch-site", "public");
      expect(await epoch()).toBe(0);
      await registry.setSiteVisibility("epoch-site", "private");
      expect(await epoch()).toBe(1);

      await registry.addInvite(id, "ben@example.com", { now: T0, max: 5 });
      await registry.removeInvite(id, "ben@example.com");
      expect(await epoch()).toBe(2);
      expect(await registry.removeInvite(id, "ben@example.com")).toBe(false);
      expect(await epoch()).toBe(2);

      await registry.grantConsent(ben.id, id, { now: T0 });
      await registry.revokeConsent(ben.id, id);
      expect(await epoch()).toBe(3);
      expect(await registry.revokeConsent(ben.id, id)).toBe(false);
      expect(await epoch()).toBe(3);
    });
  });
}
