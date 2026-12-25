/**
 * Adapter interfaces ("ports") for the dropsite server core.
 *
 * The SDK, CLI and mobile app only ever talk to the dropsite HTTP API.
 * Everything provider-specific lives behind one of these interfaces, so a
 * deployment can mix and match adapters (AWS, Docker/self-host, Cloudflare).
 *
 * Milestone 1 specifies SiteStorage and Registry (spec/milestone-1/). The
 * other interfaces are drafts for later milestones and will change.
 */

/** Identifies a site by its claimed name (the subdomain label). */
export type SiteName = string;

export interface SignedUpload {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
}

/** A file of a site version: where it is served and which blob it holds. */
export interface SiteFile {
  /** Relative POSIX path, already validated (spec/milestone-1/deploy-protocol.md). */
  path: string;
  /** Lowercase hex SHA-256 of the content. */
  hash: string;
  size: number;
}

export interface BlobRef {
  hash: string;
  size: number;
}

/**
 * Stores and serves the static files of each site (milestone 1).
 *
 * Uploads land in a per-deploy staging area and become visible only when
 * `activate` runs. See spec/milestone-1/deploy-protocol.md.
 */
export interface SiteStorage {
  /** Files of the site's live version, used to skip blobs it already has. */
  listLiveFiles(site: SiteName): Promise<SiteFile[]>;
  /** A URL the client can PUT one blob to, staged for `deployId`. */
  signUpload(
    site: SiteName,
    deployId: string,
    blob: BlobRef,
    opts: { expiresAt: Date },
  ): Promise<SignedUpload>;
  /**
   * Only for adapters whose signed URLs point at the API
   * (`PUT /uploads/{uploadToken}`), such as storage-fs. Verifies the token,
   * streams the body to staging and checks size and hash. On a refusal it
   * stops reading and leaves the body unlocked (no cancel); the API drops the
   * rest so the connection can be reused.
   */
  acceptUpload?(
    uploadToken: string,
    body: ReadableStream<Uint8Array>,
    isDeployPending: (site: SiteName, deployId: string) => Promise<boolean>,
  ): Promise<void>;
  /** Blobs staged so far for a deploy. */
  listStagedBlobs(site: SiteName, deployId: string): Promise<BlobRef[]>;
  /**
   * Makes `files` the site's live version, taking blobs from staging or from
   * the current live version. storage-fs MUST switch atomically.
   */
  activate(site: SiteName, deployId: string, files: SiteFile[]): Promise<void>;
  /** Drops a deploy's staging area (superseded, expired or finalized). */
  discardStaging(site: SiteName, deployId: string): Promise<void>;
  /** Stops serving the site at once and removes its files. */
  removeSite(site: SiteName): Promise<void>;
}

export interface SiteRecord {
  name: SiteName;
  ownerId: string;
  visibility: "private" | "signed-in" | "public";
  createdAt: string;
  liveDeployId: string | null;
  lastDeployedAt: string | null;
}

export type DeployStatus = "pending" | "finalized" | "superseded" | "expired";

export interface DeployRecord {
  id: string;
  site: SiteName;
  status: DeployStatus;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  finalizedAt: string | null;
  files: SiteFile[];
}

export type ClaimResult =
  | { kind: "created"; site: SiteRecord }
  | { kind: "existing"; site: SiteRecord }
  | { kind: "taken" }
  | { kind: "cooldown" }
  | { kind: "limit_reached" };

/** An access token as stored: never the token itself, only its SHA-256. */
export interface AccessTokenRecord {
  id: string;
  userId: string;
  /** Lowercase hex SHA-256 of the token. */
  tokenHash: string;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export type CreateUserResult =
  { kind: "created"; user: User } | { kind: "email_taken" };

/**
 * Control-plane records: users, access tokens, sites, deploys and rate-limit
 * counters (milestone 1). Implemented by db-postgres for the Docker setup and
 * by the in-memory registry in `@dropsite/server/testing` for unit tests.
 * Every method that changes state is atomic.
 *
 * Deploy records belong to one incarnation of a site: when a name is deleted
 * and claimed again, the old deploys are kept (for the cooldown period) but
 * are no longer returned for that name.
 */
export interface Registry {
  /** Resolves when the registry is reachable; used by `GET /healthz`. */
  ping(): Promise<void>;

  /** Creates a user. Emails are compared case-insensitively. */
  createUser(user: User & { createdAt: string }): Promise<CreateUserResult>;
  findUserByEmail(email: string): Promise<User | null>;
  listUsers(): Promise<User[]>;

  createAccessToken(
    token: Omit<AccessTokenRecord, "lastUsedAt" | "revokedAt">,
  ): Promise<void>;
  listAccessTokens(userId: string): Promise<AccessTokenRecord[]>;
  /** Returns false when no token has that id. Revoking twice keeps the first date. */
  revokeAccessToken(id: string, opts: { now: Date }): Promise<boolean>;
  /**
   * The user of an unrevoked token, or null. Records the use in `lastUsedAt`
   * (implementations MAY skip the write when the last use is recent).
   */
  findUserByTokenHash(
    tokenHash: string,
    opts: { now: Date },
  ): Promise<User | null>;

  getSite(name: SiteName): Promise<SiteRecord | null>;
  /** Sites owned by `ownerId`, sorted by name. */
  listSitesByOwner(ownerId: string): Promise<SiteRecord[]>;
  /**
   * Race-safe claim backed by a unique constraint. Checks, in order: the name
   * is already the caller's (`existing`), someone else's (`taken`), in another
   * user's cooldown (`cooldown`), the caller's site limit (`limit_reached`).
   */
  claimSite(
    name: SiteName,
    ownerId: string,
    opts: { now: Date; maxSites: number; visibility: SiteRecord["visibility"] },
  ): Promise<ClaimResult>;
  /**
   * Removes the site, expires its pending deploys and starts the name
   * cooldown. Returns false when the site does not exist.
   */
  deleteSite(
    name: SiteName,
    opts: { now: Date; cooldownUntil: Date },
  ): Promise<boolean>;

  /**
   * Creates a pending deploy and marks any other pending deploy of the site
   * superseded, in one step. Returns null when the site does not exist.
   */
  createDeploy(record: Omit<DeployRecord, "status" | "finalizedAt">): Promise<{
    deploy: DeployRecord;
    superseded: string[];
  } | null>;
  getDeploy(site: SiteName, id: string): Promise<DeployRecord | null>;
  /** Newest first. `nextCursor` is opaque and absent on the last page. */
  listDeploys(
    site: SiteName,
    page: { limit: number; cursor?: string },
  ): Promise<{ deploys: DeployRecord[]; nextCursor?: string }>;
  /**
   * Marks a pending, unexpired deploy finalized and makes it the site's live
   * deploy. A pending deploy whose `expiresAt` has passed becomes `expired`.
   * Returns the deploy as it is after the call (a concurrent second call sees
   * it already finalized), or null when the site has no such deploy.
   */
  finalizeDeploy(
    site: SiteName,
    id: string,
    opts: { now: Date },
  ): Promise<DeployRecord | null>;

  /** Counts one hit for `key` in the fixed window containing `now` and returns the count so far. */
  hitRateLimit(
    key: string,
    opts: { now: Date; windowSeconds: number },
  ): Promise<number>;
}

export interface DocumentRecord<T = unknown> {
  id: string;
  collection: string;
  data: T;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}

/** Per-site document collections and quota counters. */
export interface Database {
  list<T>(site: SiteName, collection: string): Promise<DocumentRecord<T>[]>;
  create<T>(
    site: SiteName,
    collection: string,
    data: T,
    ownerId: string,
  ): Promise<DocumentRecord<T>>;
  update<T>(
    site: SiteName,
    collection: string,
    id: string,
    data: T,
  ): Promise<DocumentRecord<T>>;
  delete(site: SiteName, collection: string, id: string): Promise<void>;
  incrementUsage(
    site: SiteName,
    userId: string,
    metric: string,
    amount: number,
  ): Promise<number>;
}

export interface User {
  id: string;
  name: string;
  email: string;
  image?: string;
}

/** Users, sessions, per-site consent and the CLI device flow. */
export interface Auth {
  verifySiteToken(
    token: string,
  ): Promise<{ user: User; site: SiteName } | null>;
  issueSiteToken(user: User, site: SiteName): Promise<string>;
  hasConsent(userId: string, site: SiteName): Promise<boolean>;
}

/** Publish/subscribe channels scoped to a site. */
export interface Realtime {
  publish(site: SiteName, channel: string, event: unknown): Promise<void>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** Streaming chat completions with token accounting. */
export interface AI {
  chat(
    messages: ChatMessage[],
    opts?: { model?: string; maxTokens?: number },
  ): AsyncIterable<{
    delta: string;
    inputTokens?: number;
    outputTokens?: number;
  }>;
}

/** The full set of adapters a deployment wires together. */
export interface Adapters {
  registry: Registry;
  storage: SiteStorage;
  db: Database;
  auth: Auth;
  realtime: Realtime;
  ai: AI;
}
