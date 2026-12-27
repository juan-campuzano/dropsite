import type {
  AiUsageKey,
  AppCodeRecord,
  AccountTokenRecord,
  AddInviteResult,
  AuthorizationCodeRecord,
  ClaimResult,
  Consent,
  DeviceCodeRecord,
  DeviceCodeState,
  Invite,
  DeployRecord,
  Registry,
  SiteRecord,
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

interface StoredDeviceCode extends DeviceCodeRecord {
  decision: { approve: true; userId: string } | { approve: false } | null;
  lastPolledAt: number | null;
  used: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function publicSite(site: StoredSite): SiteRecord {
  return {
    id: site.id,
    name: site.name,
    ownerId: site.ownerId,
    visibility: site.visibility,
    createdAt: site.createdAt,
    liveDeployId: site.liveDeployId,
    lastDeployedAt: site.lastDeployedAt,
    ai: site.ai,
    realtimeEpoch: site.realtimeEpoch,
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
  const tokens = new Map<string, AccountTokenRecord>();
  const invites = new Map<string, Invite[]>();
  const consents = new Map<string, { siteId: string; createdAt: string }[]>();
  const codes = new Map<string, AuthorizationCodeRecord & { used: boolean }>();
  const deviceCodes = new Map<string, StoredDeviceCode>();
  const sites: StoredSite[] = [];
  const deploys: StoredDeploy[] = [];
  const counters = new Map<string, number>();
  const appCodes = new Map<string, AppCodeRecord>();
  const aiUsage = new Map<string, number>();
  const aiInstanceUsage = new Map<string, number>();
  const usageKey = (key: AiUsageKey) =>
    `${key.day} ${key.siteId} ${key.userId}`;
  let nextKey = 1;
  let nextSeq = 1;

  const endSubscriptions = (siteId: string) => {
    const site = sites.find((s) => s.id === siteId);
    if (site) site.realtimeEpoch++;
  };
  const liveSite = (name: string) =>
    sites.find((s) => s.name === name && s.deletedAt === null);
  const siteById = (id: string) =>
    sites.find((s) => s.id === id && s.deletedAt === null);
  const tokenUsable = (token: AccountTokenRecord, now: Date) =>
    token.revokedAt === null &&
    (token.expiresAt === null ||
      new Date(token.expiresAt).getTime() > now.getTime());
  const findDeploy = (name: string, id: string) => {
    const site = liveSite(name);
    if (!site) return undefined;
    return deploys.find((d) => d.siteKey === site.key && d.id === id);
  };

  return {
    async ping() {},

    async createAccessToken(token) {
      tokens.set(token.id, {
        ...clone(token),
        kind: "pat",
        expiresAt: null,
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
        key: nextKey,
        id: `site_${nextKey++}`,
        name,
        ownerId,
        visibility,
        createdAt: now.toISOString(),
        liveDeployId: null,
        lastDeployedAt: null,
        deletedAt: null,
        cooldownUntil: null,
        ai: false,
        realtimeEpoch: 0,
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

    async setDeployFiles(site, id, files) {
      const deploy = deploys.find(
        (d) => d.id === id && d.site === site && d.status === "pending",
      );
      if (deploy) deploy.files = structuredClone(files);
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

    async setSiteVisibility(name, visibility) {
      const site = liveSite(name);
      if (!site) return null;
      site.visibility = visibility;
      if (visibility !== "public") site.realtimeEpoch++;
      return publicSite(site);
    },

    async createAccountToken(token) {
      tokens.set(token.id, {
        ...clone(token),
        lastUsedAt: null,
        revokedAt: null,
      });
    },

    async findAccessToken(tokenHash, { now, cliIdleDays }) {
      for (const token of tokens.values()) {
        if (token.tokenHash !== tokenHash || !tokenUsable(token, now)) continue;
        token.lastUsedAt = now.toISOString();
        if (token.kind !== "pat") {
          token.expiresAt = new Date(
            now.getTime() + cliIdleDays * DAY_MS,
          ).toISOString();
        }
        return clone(token);
      }
      return null;
    },

    async listAccountTokens(userId) {
      return [...tokens.values()]
        .filter((t) => t.userId === userId && t.revokedAt === null)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        )
        .map(clone);
    },

    async countActiveAccountTokens(userId, { now }) {
      return [...tokens.values()].filter(
        (t) => t.userId === userId && tokenUsable(t, now),
      ).length;
    },

    async revokeAccountToken(userId, tokenId, { now }) {
      const token = tokens.get(tokenId);
      if (!token || token.userId !== userId || token.revokedAt !== null)
        return false;
      token.revokedAt = now.toISOString();
      return true;
    },

    async addInvite(siteId, email, { now, max }): Promise<AddInviteResult> {
      const list = invites.get(siteId) ?? [];
      const existing = list.find((i) => i.email === email);
      if (existing) return { kind: "existing", invite: clone(existing) };
      if (list.length >= max) return { kind: "limit_reached" };
      const invite = { email, createdAt: now.toISOString() };
      list.push(invite);
      invites.set(siteId, list);
      return { kind: "created", invite: clone(invite) };
    },

    async removeInvite(siteId, email) {
      const list = invites.get(siteId) ?? [];
      const index = list.findIndex((i) => i.email === email);
      if (index < 0) return false;
      list.splice(index, 1);
      endSubscriptions(siteId);
      return true;
    },

    async listInvites(siteId) {
      return [...(invites.get(siteId) ?? [])]
        .sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0))
        .map(clone);
    },

    async isInvited(siteId, email) {
      return (invites.get(siteId) ?? []).some((i) => i.email === email);
    },

    async grantConsent(userId, siteId, { now }) {
      const list = consents.get(userId) ?? [];
      if (!list.some((c) => c.siteId === siteId))
        list.push({ siteId, createdAt: now.toISOString() });
      consents.set(userId, list);
    },

    async hasConsent(userId, siteId) {
      return (consents.get(userId) ?? []).some((c) => c.siteId === siteId);
    },

    async listConsents(userId): Promise<Consent[]> {
      const result: Consent[] = [];
      for (const c of consents.get(userId) ?? []) {
        const site = siteById(c.siteId);
        if (site)
          result.push({
            site: site.name,
            siteId: site.id,
            createdAt: c.createdAt,
          });
      }
      return result.sort((a, b) =>
        a.site < b.site ? -1 : a.site > b.site ? 1 : 0,
      );
    },

    async revokeConsent(userId, siteId) {
      const list = consents.get(userId) ?? [];
      const index = list.findIndex((c) => c.siteId === siteId);
      if (index < 0) return false;
      list.splice(index, 1);
      endSubscriptions(siteId);
      return true;
    },

    async createAuthorizationCode(code) {
      codes.set(code.codeHash, { ...clone(code), used: false });
    },

    async consumeAuthorizationCode(codeHash, { now }) {
      const code = codes.get(codeHash);
      if (!code || code.used) return null;
      if (new Date(code.expiresAt).getTime() <= now.getTime()) return null;
      code.used = true;
      const { used: _used, ...rest } = code;
      return clone(rest);
    },

    async createDeviceCode(record) {
      deviceCodes.set(record.deviceCodeHash, {
        ...clone(record),
        decision: null,
        lastPolledAt: null,
        used: false,
      });
    },

    async deleteExpiredDeviceCodes({ before }) {
      let count = 0;
      for (const [hash, code] of deviceCodes) {
        if (new Date(code.expiresAt) < before) {
          deviceCodes.delete(hash);
          count++;
        }
      }
      return count;
    },

    async findDeviceCodeByUserCode(userCode, { now }) {
      for (const code of deviceCodes.values()) {
        if (
          code.userCode === userCode &&
          !code.used &&
          code.decision === null &&
          new Date(code.expiresAt).getTime() > now.getTime()
        ) {
          const { decision: _d, lastPolledAt: _l, used: _u, ...rest } = code;
          return clone(rest);
        }
      }
      return null;
    },

    async decideDeviceCode(userCode, decision, { now }) {
      for (const code of deviceCodes.values()) {
        if (
          code.userCode === userCode &&
          !code.used &&
          code.decision === null &&
          new Date(code.expiresAt).getTime() > now.getTime()
        ) {
          code.decision = clone(decision);
          return true;
        }
      }
      return false;
    },

    async pollDeviceCode(deviceCodeHash, { now }): Promise<DeviceCodeState> {
      const code = deviceCodes.get(deviceCodeHash);
      if (!code || code.used) return { kind: "invalid" };
      const t = now.getTime();
      if (new Date(code.expiresAt).getTime() <= t) return { kind: "expired" };
      const last = code.lastPolledAt;
      code.lastPolledAt = t;
      if (last !== null && t - last < code.intervalSeconds * 1000)
        return { kind: "slow_down" };
      if (code.decision === null) return { kind: "pending" };
      if (!code.decision.approve) return { kind: "denied" };
      code.used = true;
      return {
        kind: "approved",
        userId: code.decision.userId,
        clientName: code.clientName,
      };
    },

    async createAppCode(record, { now }) {
      for (const [hash, code] of appCodes)
        if (new Date(code.expiresAt) <= now) appCodes.delete(hash);
      appCodes.set(record.codeHash, clone(record));
    },

    async consumeAppCode(codeHash, { now }) {
      const code = appCodes.get(codeHash);
      appCodes.delete(codeHash);
      return code && new Date(code.expiresAt) > now ? code : null;
    },

    async setSiteAi(name, ai) {
      const site = liveSite(name);
      if (!site) return null;
      site.ai = ai;
      return publicSite(site);
    },

    async reserveAiTokens(key, { tokens, maxUser, maxInstance }) {
      const id = usageKey(key);
      const user = aiUsage.get(id) ?? 0;
      const instance = aiInstanceUsage.get(key.day) ?? 0;
      if (user + tokens > maxUser) return { kind: "over", budget: "user" };
      if (instance + tokens > maxInstance)
        return { kind: "over", budget: "instance" };
      aiUsage.set(id, user + tokens);
      aiInstanceUsage.set(key.day, instance + tokens);
      return { kind: "reserved" };
    },

    async adjustAiTokens(key, delta) {
      const id = usageKey(key);
      const user = aiUsage.get(id);
      if (user !== undefined) aiUsage.set(id, Math.max(0, user + delta));
      const instance = aiInstanceUsage.get(key.day);
      if (instance !== undefined)
        aiInstanceUsage.set(key.day, Math.max(0, instance + delta));
    },

    async getAiUsage({ day, siteId, userId }) {
      let site = 0;
      for (const [id, tokens] of aiUsage)
        if (id.startsWith(`${day} ${siteId} `)) site += tokens;
      return {
        user: aiUsage.get(usageKey({ day, siteId, userId })) ?? 0,
        site,
      };
    },

    async deleteAiUsageBefore(day) {
      for (const id of aiUsage.keys())
        if (id.slice(0, 10) < day) aiUsage.delete(id);
      for (const key of aiInstanceUsage.keys())
        if (key < day) aiInstanceUsage.delete(key);
    },

    async hitRateLimit(key, { now, windowSeconds }) {
      const windowStart =
        Math.floor(now.getTime() / 1000 / windowSeconds) * windowSeconds;
      const bucket = `${key}\u0000${windowSeconds}\u0000${windowStart}`;
      const count = (counters.get(bucket) ?? 0) + 1;
      counters.set(bucket, count);
      return count;
    },

    async peekRateLimit(key, { now, windowSeconds }) {
      const windowStart =
        Math.floor(now.getTime() / 1000 / windowSeconds) * windowSeconds;
      return (
        counters.get(`${key}\u0000${windowSeconds}\u0000${windowStart}`) ?? 0
      );
    },
  };
}
