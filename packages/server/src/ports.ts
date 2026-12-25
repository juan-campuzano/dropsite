/**
 * Adapter interfaces ("ports") for the dropsite server core.
 *
 * The SDK, CLI and mobile app only ever talk to the dropsite HTTP API.
 * Everything provider-specific lives behind one of these interfaces, so a
 * deployment can mix and match adapters (AWS, Docker/self-host, Cloudflare).
 *
 * These are early drafts and will change.
 */

/** Identifies a site by its claimed name (the subdomain label). */
export type SiteName = string;

export interface SignedUpload {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
}

/** Stores and serves the static files of each site. */
export interface SiteStorage {
  list(site: SiteName): Promise<{ path: string; hash: string; size: number }[]>;
  signUpload(
    site: SiteName,
    path: string,
    opts: { contentType: string; maxBytes: number },
  ): Promise<SignedUpload>;
  remove(site: SiteName, paths: string[]): Promise<void>;
  removeSite(site: SiteName): Promise<void>;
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
  verifySiteToken(token: string): Promise<{ user: User; site: SiteName } | null>;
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
  ): AsyncIterable<{ delta: string; inputTokens?: number; outputTokens?: number }>;
}

/** The full set of adapters a deployment wires together. */
export interface Adapters {
  storage: SiteStorage;
  db: Database;
  auth: Auth;
  realtime: Realtime;
  ai: AI;
}
