import type {
  AccessTokenRecord,
  ClaimResult,
  CreateUserResult,
  DeployRecord,
  Registry,
  SiteRecord,
  User,
} from "../ports.js";
import { InvalidCursorError } from "../registry-errors.js";

interface StoredSite extends SiteRecord {
  /** Internal id of this incarnation of the name. */
  key: number;
  deletedAt: string | null;
  cooldownUntil: string | null;
}

interface StoredDeploy extends DeployRecord {
  siteKey: number;
  seq: number;
}

const clone = <T>(value: T): T => structuredClone(value);

function publicSite(site: StoredSite): SiteRecord {
  return {
    name: site.name,
    ownerId: site.ownerId,
    visibility: site.visibility,
    createdAt: site.createdAt,
    liveDeployId: site.liveDeployId,
    lastDeployedAt: site.lastDeployedAt,
  };
}

function publicDeploy(deploy: StoredDeploy): DeployRecord {
  const { siteKey: _siteKey, seq: _seq, ...rest } = deploy;
  return clone(rest);
}

/**
 * In-memory `Registry` for unit tests. Same behavior as db-postgres (both
 * pass `describeRegistryContract`), no persistence. Every method runs without
 * yielding inside its critical section, which makes it atomic.
 */
export function createMemoryRegistry(): Registry {
  const users = new Map<string, User & { createdAt: string }>();
  const tokens = new Map<string, AccessTokenRecord>();
  const sites: StoredSite[] = [];
  const deploys: StoredDeploy[] = [];
  const counters = new Map<string, number>();
  let nextKey = 1;
  let nextSeq = 1;

  const liveSite = (name: string) =>
    sites.find((s) => s.name === name && s.deletedAt === null);
  const findDeploy = (name: string, id: string) => {
    const site = liveSite(name);
    if (!site) return undefined;
    return deploys.find((d) => d.siteKey === site.key && d.id === id);
  };

  return {
    async ping() {},

    async createUser(user): Promise<CreateUserResult> {
      const email = user.email.toLowerCase();
      for (const existing of users.values()) {
        if (existing.email.toLowerCase() === email)
          return { kind: "email_taken" };
      }
      users.set(user.id, clone(user));
      const { createdAt: _createdAt, ...rest } = user;
      return { kind: "created", user: clone(rest) };
    },

    async findUserByEmail(email) {
      const wanted = email.toLowerCase();
      for (const user of users.values()) {
        if (user.email.toLowerCase() === wanted) {
          const { createdAt: _createdAt, ...rest } = user;
          return clone(rest);
        }
      }
      return null;
    },

    async listUsers() {
      return [...users.values()]
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        )
        .map(({ createdAt: _createdAt, ...rest }) => clone(rest));
    },

    async createAccessToken(token) {
      tokens.set(token.id, {
        ...clone(token),
        lastUsedAt: null,
        revokedAt: null,
      });
    },

    async listAccessTokens(userId) {
      return [...tokens.values()]
        .filter((t) => t.userId === userId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        )
        .map(clone);
    },

    async revokeAccessToken(id, { now }) {
      const token = tokens.get(id);
      if (!token) return false;
      token.revokedAt ??= now.toISOString();
      return true;
    },

    async findUserByTokenHash(tokenHash, { now }) {
      for (const token of tokens.values()) {
        if (token.tokenHash !== tokenHash || token.revokedAt !== null) continue;
        token.lastUsedAt = now.toISOString();
        const user = users.get(token.userId);
        if (!user) return null;
        const { createdAt: _createdAt, ...rest } = user;
        return clone(rest);
      }
      return null;
    },

    async getSite(name) {
      const site = liveSite(name);
      return site ? publicSite(site) : null;
    },

    async listSitesByOwner(ownerId) {
      return sites
        .filter((s) => s.ownerId === ownerId && s.deletedAt === null)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(publicSite);
    },

    async claimSite(
      name,
      ownerId,
      { now, maxSites, visibility },
    ): Promise<ClaimResult> {
      const existing = liveSite(name);
      if (existing) {
        return existing.ownerId === ownerId
          ? { kind: "existing", site: publicSite(existing) }
          : { kind: "taken" };
      }
      const inCooldown = sites.some(
        (s) =>
          s.name === name &&
          s.deletedAt !== null &&
          s.ownerId !== ownerId &&
          s.cooldownUntil !== null &&
          new Date(s.cooldownUntil).getTime() > now.getTime(),
      );
      if (inCooldown) return { kind: "cooldown" };
      const owned = sites.filter(
        (s) => s.ownerId === ownerId && s.deletedAt === null,
      ).length;
      if (owned >= maxSites) return { kind: "limit_reached" };
      const site: StoredSite = {
        key: nextKey++,
        name,
        ownerId,
        visibility,
        createdAt: now.toISOString(),
        liveDeployId: null,
        lastDeployedAt: null,
        deletedAt: null,
        cooldownUntil: null,
      };
      sites.push(site);
      return { kind: "created", site: publicSite(site) };
    },

    async deleteSite(name, { now, cooldownUntil }) {
      const site = liveSite(name);
      if (!site) return false;
      site.deletedAt = now.toISOString();
      site.cooldownUntil = cooldownUntil.toISOString();
      for (const d of deploys) {
        if (d.siteKey === site.key && d.status === "pending")
          d.status = "expired";
      }
      return true;
    },

    async createDeploy(record) {
      const site = liveSite(record.site);
      if (!site) return null;
      const superseded: string[] = [];
      for (const d of deploys) {
        if (d.siteKey === site.key && d.status === "pending") {
          d.status = "superseded";
          superseded.push(d.id);
        }
      }
      const stored: StoredDeploy = {
        ...clone(record),
        status: "pending",
        finalizedAt: null,
        siteKey: site.key,
        seq: nextSeq++,
      };
      deploys.push(stored);
      return { deploy: publicDeploy(stored), superseded };
    },

    async getDeploy(site, id) {
      const deploy = findDeploy(site, id);
      return deploy ? publicDeploy(deploy) : null;
    },

    async listDeploys(name, { limit, cursor }) {
      let before = Number.POSITIVE_INFINITY;
      if (cursor !== undefined) {
        if (!/^\d+$/.test(cursor)) throw new InvalidCursorError();
        before = Number(cursor);
      }
      const site = liveSite(name);
      if (!site) return { deploys: [] };
      const matching = deploys
        .filter((d) => d.siteKey === site.key && d.seq < before)
        .sort((a, b) => b.seq - a.seq);
      const page = matching.slice(0, limit);
      const result: { deploys: DeployRecord[]; nextCursor?: string } = {
        deploys: page.map(publicDeploy),
      };
      if (matching.length > limit)
        result.nextCursor = String(page[page.length - 1]!.seq);
      return result;
    },

    async finalizeDeploy(name, id, { now }) {
      const site = liveSite(name);
      const deploy = findDeploy(name, id);
      if (!site || !deploy) return null;
      if (deploy.status === "pending") {
        if (new Date(deploy.expiresAt).getTime() <= now.getTime()) {
          deploy.status = "expired";
        } else {
          deploy.status = "finalized";
          deploy.finalizedAt = now.toISOString();
          site.liveDeployId = deploy.id;
          site.lastDeployedAt = deploy.finalizedAt;
        }
      }
      return publicDeploy(deploy);
    },

    async hitRateLimit(key, { now, windowSeconds }) {
      const windowStart =
        Math.floor(now.getTime() / 1000 / windowSeconds) * windowSeconds;
      const bucket = `${key}\u0000${windowSeconds}\u0000${windowStart}`;
      const count = (counters.get(bucket) ?? 0) + 1;
      counters.set(bucket, count);
      return count;
    },
  };
}
