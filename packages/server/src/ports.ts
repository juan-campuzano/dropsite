/**
 * Adapter interfaces ("ports") for the dropsite server core.
 *
 * The SDK, CLI and mobile app only ever talk to the dropsite HTTP API.
 * Everything provider-specific lives behind one of these interfaces, so a
 * deployment can mix and match adapters (AWS, Docker/self-host, Cloudflare).
 *
 * Milestone 1 specifies SiteStorage and Registry (spec/milestone-1/).
 * Milestone 2 specifies Auth, Database and the milestone 2 additions to
 * Registry and SiteStorage (spec/milestone-2/). Realtime and AI are drafts
 * for milestone 4 and will change.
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
   * streams the body to staging and checks size and hash. `isPending` says
   * whether the deploy or user file the token is for still takes uploads; it
   * is asked before and after the body. On a refusal it stops reading and
   * leaves the body unlocked (no cancel); the API drops the rest so the
   * connection can be reused.
   */
  acceptUpload?(
    uploadToken: string,
    body: ReadableStream<Uint8Array>,
    isPending: (target: UploadTarget) => Promise<boolean>,
  ): Promise<void>;
  /**
   * What a valid, unexpired upload token is for, or null. Lets the API answer
   * CORS for user-file uploads (spec/milestone-2/site-sign-in.md#cors-on-the-api).
   */
  uploadTarget?(uploadToken: string): UploadTarget | null;
  /** Blobs staged so far for a deploy. */
  listStagedBlobs(site: SiteName, deployId: string): Promise<BlobRef[]>;
  /** A staged blob's content, such as an uploaded archive, or null. */
  readStagedBlob(
    site: SiteName,
    deployId: string,
    hash: string,
  ): Promise<Uint8Array | null>;
  /**
   * Stages a blob the server made itself, unpacking an archive. The caller
   * has hashed `content`.
   */
  stageBlob(
    site: SiteName,
    deployId: string,
    hash: string,
    content: Uint8Array,
  ): Promise<void>;
  /**
   * Makes `files` the site's live version, taking blobs from staging or from
   * the current live version. storage-fs MUST switch atomically.
   */
  activate(site: SiteName, deployId: string, files: SiteFile[]): Promise<void>;
  /** Drops a deploy's staging area (superseded, expired or finalized). */
  discardStaging(site: SiteName, deployId: string): Promise<void>;
  /** Stops serving the site at once and removes its files. */
  removeSite(site: SiteName): Promise<void>;
  /**
   * Makes the edge serve the site with this visibility (milestone 2).
   * Resolves only once the edge will use it (storage-fs: the `public`
   * marker, created with one rename or removed with one unlink). `siteId` is
   * the incarnation of the name; an edge that checks site sessions itself
   * needs it (spec/milestone-3/storage.md#visibility-and-removal).
   */
  setVisibility(
    site: SiteName,
    visibility: Visibility,
    siteId: SiteId,
  ): Promise<void>;

  // User files (milestone 2, spec/milestone-2/files.md). They live beside the
  // site's versions: activating a deploy never touches them, removing the site
  // removes them.

  /** A URL the client can PUT a user file's content to. */
  signFileUpload(
    site: SiteName,
    siteId: SiteId,
    fileId: string,
    blob: BlobRef & { contentType: string },
    opts: { expiresAt: Date },
  ): Promise<SignedUpload>;
  /** Size and SHA-256 of the uploaded content (staged or committed), or null. */
  statFile(site: SiteName, fileId: string): Promise<StoredFile | null>;
  /** Moves an uploaded file from staging to its final place. Idempotent. */
  commitFile(site: SiteName, fileId: string): Promise<void>;
  /** Streams a committed file, or null. */
  readFile(
    site: SiteName,
    fileId: string,
  ): Promise<ReadableStream<Uint8Array> | null>;
  /** Removes a file, staged or committed. Idempotent. */
  deleteFile(site: SiteName, fileId: string): Promise<void>;
}

/**
 * Runs `fn` while no other deploy creation, finalize, visibility change or
 * deletion of `site` runs, in this process or any other that shares the lock.
 */
export type SiteLock = <T>(site: SiteName, fn: () => Promise<T>) => Promise<T>;

export interface SiteRecord {
  /** Id of this incarnation of the name (milestone 2): new on every claim. */
  id: SiteId;
  name: SiteName;
  ownerId: string;
  visibility: "private" | "signed-in" | "public";
  createdAt: string;
  liveDeployId: string | null;
  lastDeployedAt: string | null;
  /** Whether the owner turned the AI proxy on for the site (milestone 4). */
  ai: boolean;
  /** Part of every data topic; raised when someone's access is taken away. */
  realtimeEpoch: number;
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
  /**
   * The zip of an archive deploy (milestone 4); `files` is empty until it is
   * unpacked at finalize.
   */
  archive?: BlobRef;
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
 * Control-plane records: access tokens, sites, deploys and rate-limit
 * counters (milestone 1), plus the milestone 2 records of
 * `RegistryMilestone2`. Users live in the `Auth` adapter; the registry refers
 * to them by id. Implemented by db-postgres for the Docker setup and
 * by the in-memory registry in `@dropsite/server/testing` for unit tests.
 * Every method that changes state is atomic.
 *
 * Deploy records belong to one incarnation of a site: when a name is deleted
 * and claimed again, the old deploys are kept (for the cooldown period) but
 * are no longer returned for that name.
 */
export interface Registry extends RegistryMilestone2, RegistryMilestone4 {
  /** Resolves when the registry is reachable; used by `GET /healthz`. */
  ping(): Promise<void>;

  createAccessToken(
    token: Omit<AccessTokenRecord, "lastUsedAt" | "revokedAt">,
  ): Promise<void>;
  /** Every token of the user, revoked ones included, with their kind. */
  listAccessTokens(userId: string): Promise<AccountTokenRecord[]>;
  /** Returns false when no token has that id. Revoking twice keeps the first date. */
  revokeAccessToken(id: string, opts: { now: Date }): Promise<boolean>;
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
  /** Records the files unpacked from a pending deploy's archive. */
  setDeployFiles(site: SiteName, id: string, files: SiteFile[]): Promise<void>;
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

// ---------------------------------------------------------------------------
// Milestone 2 (spec/milestone-2/).
//
// `Registry` extends `RegistryMilestone2`, `SiteRecord` carries the site
// incarnation id, users live in `Auth`, and `SiteStorage` stores user files.
// ---------------------------------------------------------------------------

export type Visibility = SiteRecord["visibility"];

/** Opaque id of one incarnation of a site name (claim to deletion). */
export type SiteId = string;

/** `app`: a native app's token (milestone 4), which expires like `cli`'s. */
export type TokenKind = "pat" | "cli" | "app";

/** Account token as stored in milestone 2 (never the token, only its SHA-256). */
export interface AccountTokenRecord extends AccessTokenRecord {
  kind: TokenKind;
  /**
   * CLI and app tokens: when the token expires if not used again. Null for
   * personal tokens.
   */
  expiresAt: string | null;
}

export interface Invite {
  email: string;
  createdAt: string;
}

export type AddInviteResult =
  | { kind: "created"; invite: Invite }
  | { kind: "existing"; invite: Invite }
  | { kind: "limit_reached" };

export interface Consent {
  site: SiteName;
  siteId: SiteId;
  createdAt: string;
}

/** A one-time code of the site sign-in flow (spec/milestone-2/site-sign-in.md). */
export interface AuthorizationCodeRecord {
  /** Lowercase hex SHA-256 of the code. */
  codeHash: string;
  userId: string;
  siteId: SiteId;
  site: SiteName;
  /** base64url S256 challenge. */
  codeChallenge: string;
  redirectUri: string;
  expiresAt: string;
}

/** A one-time code of a native app's sign-in (spec/milestone-4/app.md). */
export interface AppCodeRecord {
  /** Lowercase hex SHA-256 of the code. */
  codeHash: string;
  userId: string;
  /** base64url S256 challenge. */
  codeChallenge: string;
  clientName: string;
  expiresAt: string;
}

export type DeviceCodeState =
  | { kind: "pending" }
  | { kind: "slow_down" }
  | { kind: "approved"; userId: string; clientName: string | null }
  | { kind: "denied" }
  | { kind: "expired" }
  | { kind: "invalid" };

export interface DeviceCodeRecord {
  /** Lowercase hex SHA-256 of the device code. */
  deviceCodeHash: string;
  /** Normalized: 8 characters, no hyphen. */
  userCode: string;
  clientName: string | null;
  createdAt: string;
  expiresAt: string;
  intervalSeconds: number;
}

export interface RegistryMilestone2 {
  /** Sets a site's visibility. Returns null when the site does not exist.
   * Any visibility but `public` also raises the realtime epoch.
   */
  setSiteVisibility(
    name: SiteName,
    visibility: Visibility,
  ): Promise<SiteRecord | null>;

  // Account tokens.
  createAccountToken(
    token: Omit<AccountTokenRecord, "lastUsedAt" | "revokedAt">,
  ): Promise<void>;
  /**
   * An unrevoked, unexpired token by hash, or null. Records the use in
   * `lastUsedAt` and, for CLI tokens, moves `expiresAt` forward by the idle
   * expiry (implementations MAY skip writes when the last use is recent).
   */
  findAccessToken(
    tokenHash: string,
    opts: { now: Date; cliIdleDays: number },
  ): Promise<AccountTokenRecord | null>;
  listAccountTokens(userId: string): Promise<AccountTokenRecord[]>;
  countActiveAccountTokens(
    userId: string,
    opts: { now: Date },
  ): Promise<number>;
  /** Revokes a token of `userId`. False when the user has no such token. */
  revokeAccountToken(
    userId: string,
    tokenId: string,
    opts: { now: Date },
  ): Promise<boolean>;

  // Invites (per site incarnation).
  addInvite(
    siteId: SiteId,
    email: string,
    opts: { now: Date; max: number },
  ): Promise<AddInviteResult>;
  /** Removing one also raises the site's realtime epoch, atomically. */
  removeInvite(siteId: SiteId, email: string): Promise<boolean>;
  listInvites(siteId: SiteId): Promise<Invite[]>;
  isInvited(siteId: SiteId, email: string): Promise<boolean>;

  // Consents (per user and site incarnation).
  grantConsent(
    userId: string,
    siteId: SiteId,
    opts: { now: Date },
  ): Promise<void>;
  hasConsent(userId: string, siteId: SiteId): Promise<boolean>;
  listConsents(userId: string): Promise<Consent[]>;
  /** Revoking one also raises the site's realtime epoch, atomically. */
  revokeConsent(userId: string, siteId: SiteId): Promise<boolean>;

  // Site sign-in authorization codes.
  createAuthorizationCode(code: AuthorizationCodeRecord): Promise<void>;
  /** Returns the code and marks it used, at most once even under concurrency; null if unknown, used or expired. */
  consumeAuthorizationCode(
    codeHash: string,
    opts: { now: Date },
  ): Promise<AuthorizationCodeRecord | null>;

  // Device-code flow.
  createDeviceCode(record: DeviceCodeRecord): Promise<void>;
  /** Pending, unexpired code by user code, for the approval page. */
  findDeviceCodeByUserCode(
    userCode: string,
    opts: { now: Date },
  ): Promise<DeviceCodeRecord | null>;
  /** Approves or denies a pending code. False when it is unknown, used or expired. */
  decideDeviceCode(
    userCode: string,
    decision: { approve: true; userId: string } | { approve: false },
    opts: { now: Date },
  ): Promise<boolean>;
  /**
   * Records a poll and reports the state. `approved` is returned once; the
   * code is used up by it, and later polls report `invalid`.
   */
  pollDeviceCode(
    deviceCodeHash: string,
    opts: { now: Date },
  ): Promise<DeviceCodeState>;

  /**
   * Deletes device codes that expired before `before` and returns how many.
   * Run by scheduled maintenance.
   */
  deleteExpiredDeviceCodes(opts: { before: Date }): Promise<number>;

  /**
   * The count `hitRateLimit` has recorded for `key` in the current window,
   * without adding a hit. Used where only some outcomes count, such as
   * failed sign-ins.
   */
  peekRateLimit(
    key: string,
    opts: { now: Date; windowSeconds: number },
  ): Promise<number>;
}

/** Where an upload token points: a deploy blob or a user file. */
export type UploadTarget =
  | { kind: "deploy"; site: SiteName; deployId: string }
  | { kind: "file"; site: SiteName; siteId: SiteId; fileId: string };

export interface StoredFile {
  size: number;
  hash: string;
}

export interface DocumentRecord<T = unknown> {
  id: string;
  collection: string;
  data: T;
  visibility: "site" | "owner";
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Who is asking, for row-level isolation. `db-postgres` turns it into
 * `SET LOCAL ROLE dropsite_data` plus `dropsite.site_id`, `dropsite.user_id`
 * and `dropsite.site_owner` (spec/milestone-2/data.md#isolation).
 */
export interface DataScope {
  siteId: SiteId;
  /** Null for anonymous reads of a public site. */
  userId: string | null;
  isSiteOwner: boolean;
}

export type CreateDocumentResult<T> =
  | { kind: "created"; document: DocumentRecord<T> }
  | { kind: "document_limit_reached" }
  | { kind: "collection_limit_reached" };

export type UpdateDocumentResult<T> =
  | { kind: "updated"; document: DocumentRecord<T> }
  | { kind: "not_found" }
  | { kind: "too_large"; actual: number }
  | { kind: "invalid" };

export type FileStatus = "pending" | "ready";

export interface FileRecord {
  id: string;
  name: string;
  size: number;
  contentType: string;
  sha256: string;
  ownerId: string;
  status: FileStatus;
  createdAt: string;
}

export type CreateFileResult =
  | { kind: "created"; file: FileRecord }
  | {
      kind: "quota_exceeded";
      limit: "maxSiteUploadBytes" | "maxFilesPerSite";
      max: number;
    };

export interface Page<T> {
  items: T[];
  /** Opaque; absent on the last page. */
  nextCursor?: string;
}

/**
 * Per-site documents and file records (milestone 2). Every method is scoped
 * to one site incarnation; there is no way to read or write across sites.
 * Limits are checked atomically with the write. Malformed cursors throw
 * `InvalidCursorError`.
 */
export interface Database {
  ping(): Promise<void>;

  createDocument<T>(
    scope: DataScope,
    input: {
      collection: string;
      id: string;
      data: T;
      visibility: "site" | "owner";
      now: Date;
      maxDocuments: number;
      maxCollections: number;
    },
  ): Promise<CreateDocumentResult<T>>;
  /** Null when missing or not readable in this scope (owner documents). */
  getDocument<T>(
    scope: DataScope,
    collection: string,
    id: string,
  ): Promise<DocumentRecord<T> | null>;
  listDocuments<T>(
    scope: DataScope,
    collection: string,
    page: {
      limit: number;
      cursor?: string;
      order: "asc" | "desc";
      ownerId?: string;
    },
  ): Promise<Page<DocumentRecord<T>>>;
  /** Applies an RFC 7396 merge patch atomically and checks the result's size and depth. */
  patchDocument<T>(
    scope: DataScope,
    collection: string,
    id: string,
    patch: Record<string, unknown>,
    opts: { now: Date; maxBytes: number; maxDepth: number },
  ): Promise<UpdateDocumentResult<T>>;
  deleteDocument(
    scope: DataScope,
    collection: string,
    id: string,
  ): Promise<boolean>;
  listCollections(
    scope: DataScope,
  ): Promise<{ name: string; documentCount: number }[]>;

  /** Records a pending file, checking the site's byte and count quotas atomically. */
  createFile(
    scope: DataScope,
    file: Omit<FileRecord, "status"> & { site: SiteName },
    opts: { maxSiteBytes: number; maxFiles: number },
  ): Promise<CreateFileResult>;
  getFile(scope: DataScope, id: string): Promise<FileRecord | null>;
  listFiles(
    scope: DataScope,
    page: { limit: number; cursor?: string; ownerId?: string },
  ): Promise<Page<FileRecord>>;
  markFileReady(scope: DataScope, id: string): Promise<FileRecord | null>;
  deleteFileRecord(scope: DataScope, id: string): Promise<boolean>;
  /** Deletes pending files created before `before`; returns them so storage can drop their bytes. */
  expirePendingFiles(opts: {
    before: Date;
  }): Promise<{ siteId: SiteId; site: SiteName; id: string }[]>;

  /** Deletes every document and file record of a site incarnation. */
  deleteSiteData(siteId: SiteId): Promise<void>;
}

export interface User {
  id: string;
  name: string;
  /** Stored lowercased. */
  email: string;
  image?: string | null;
  /** Milestone 2: the instance knows the person controls the email. */
  emailVerified: boolean;
  /** Milestone 2: stored right to claim sites (DROPSITE_PUBLISHERS=all overrides it). */
  canPublish: boolean;
}

export interface SignInMethods {
  password: true;
  signUp: boolean;
  providers: ("github" | "google")[];
  emailDelivery: boolean;
}

/**
 * Users and sign-in on the API host (milestone 2, spec/milestone-2/accounts.md).
 * Site sessions, site tokens, consents and the device flow are handled by the
 * server core, not by this adapter, so another auth provider only has to
 * implement this interface.
 */
export interface Auth {
  ping(): Promise<void>;
  /**
   * Handles a request under `/auth/` on the API host (sign-in and sign-up
   * posts, OAuth redirects and callbacks, email links, sign-out). Returns null
   * for paths it does not own.
   */
  handle(request: Request): Promise<Response | null>;
  /** The user of the platform session carried by the request's cookies, or null. */
  getSessionUser(request: Request): Promise<User | null>;
  /** Headers that end the platform session (used by `POST /logout`). */
  signOut(request: Request): Promise<Headers>;
  methods(): SignInMethods;

  getUser(id: string): Promise<User | null>;
  findUserByEmail(email: string): Promise<User | null>;
  listUsers(): Promise<User[]>;
  createUser(input: {
    id?: string;
    email: string;
    name: string;
    password?: string;
    emailVerified: boolean;
    canPublish: boolean;
    createdAt: string;
  }): Promise<CreateUserResult>;
  /** Returns false when no user has that id. Setting a password ends the user's sessions. */
  updateUser(
    id: string,
    changes: {
      password?: string;
      emailVerified?: boolean;
      canPublish?: boolean;
      name?: string;
    },
  ): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Milestone 4 (spec/milestone-4/).
// ---------------------------------------------------------------------------

/** One user's AI budget on one site, for one UTC day (`YYYY-MM-DD`). */
export interface AiUsageKey {
  siteId: SiteId;
  userId: string;
  day: string;
}

export type AiReservation =
  | { kind: "reserved" }
  /** The budget that has too little left. */
  | { kind: "over"; budget: "user" | "instance" };

/** AI token accounting and the site's AI switch (spec/milestone-4/ai.md). */
export interface RegistryMilestone4 {
  /** Returns the site after the change, or null when it does not exist. */
  /** Stores an app sign-in code, dropping those already expired at `now`. */
  createAppCode(record: AppCodeRecord, opts: { now: Date }): Promise<void>;
  /** The code's record, once: null when unknown, used or expired. */
  consumeAppCode(
    codeHash: string,
    opts: { now: Date },
  ): Promise<AppCodeRecord | null>;
  setSiteAi(name: SiteName, ai: boolean): Promise<SiteRecord | null>;
  /**
   * Adds `tokens` to both the user's and the instance's count for the day, or
   * to neither when either would pass its maximum. Atomic: concurrent calls
   * never overdraw.
   */
  reserveAiTokens(
    key: AiUsageKey,
    opts: { tokens: number; maxUser: number; maxInstance: number },
  ): Promise<AiReservation>;
  /** Corrects a reservation: adds `delta`, which may be negative, to both counts. */
  adjustAiTokens(key: AiUsageKey, delta: number): Promise<void>;
  /** Tokens counted for the day: by the user on the site, and by the whole site. */
  getAiUsage(key: AiUsageKey): Promise<{ user: number; site: number }>;
  /** Drops the counts of days before `day`. */
  deleteAiUsageBefore(day: string): Promise<void>;
}

/**
 * Publish/subscribe (spec/milestone-4/realtime.md). The server computes the
 * topics, and subscribers prove their right to them with a ticket.
 */
export interface Realtime {
  /** Where subscribers connect. */
  endpoint(): { url: string; host: string };
  publish(topic: string, event: unknown): Promise<void>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** A piece of the answer, or how it ended. `end` comes once, last. */
export type ChatEvent =
  | { type: "delta"; text: string }
  | {
      type: "end";
      finishReason: "stop" | "length";
      /** Absent when the provider reports none. */
      usage?: { inputTokens: number; outputTokens: number };
    };

/** Streaming chat completions with token accounting (spec/milestone-4/ai.md). */
export interface AI {
  /**
   * The operator chooses the model. Aborting `signal` stops the provider
   * request; the iterator then throws.
   */
  chat(
    messages: ChatMessage[],
    opts: { maxTokens: number; signal: AbortSignal },
  ): AsyncIterable<ChatEvent>;
}

/** The full set of adapters a deployment wires together. */
export interface Adapters {
  registry: Registry & RegistryMilestone2;
  storage: SiteStorage;
  db: Database;
  auth: Auth;
  realtime: Realtime;
  ai: AI;
}
