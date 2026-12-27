/** The signed-in user, as a site sees them. */
export interface User {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

export type DocumentVisibility = "site" | "owner";

export interface Document<T = Record<string, unknown>> {
  id: string;
  collection: string;
  data: T;
  visibility: DocumentVisibility;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentList<T = Record<string, unknown>> {
  documents: Document<T>[];
  nextCursor?: string;
}

export interface ListOptions {
  limit?: number;
  cursor?: string;
  order?: "asc" | "desc";
  owner?: "me";
}

export interface FileListOptions {
  limit?: number;
  cursor?: string;
  owner?: "me";
}

/** A user file (spec/milestone-2/files.md#model). */
export interface DropsiteFile {
  id: string;
  name: string;
  size: number;
  contentType: string;
  sha256: string;
  ownerId: string;
  status: "pending" | "ready";
  createdAt: string;
  url?: string;
}

export interface FileList {
  files: DropsiteFile[];
  nextCursor?: string;
}

/** What `/_ds/session` answers (spec/milestone-2/site-sign-in.md). */
export interface Session {
  site: string;
  apiUrl: string;
  visibility: "private" | "signed-in" | "public";
  user: User | null;
  token: string | null;
  expiresAt: string | null;
  limits: { maxDocumentBytes: number; maxUploadBytes: number };
}

/** A typed recursive partial: what a JSON merge patch may hold. */
export type MergePatch<T> = {
  [K in keyof T]?: T[K] extends object ? MergePatch<T[K]> | null : T[K] | null;
} & Record<string, unknown>;

export interface CollectionHandlers<T = Record<string, unknown>> {
  onCreate?(document: Document<T>): void;
  onUpdate?(document: Document<T>): void;
  onDelete?(id: string): void;
  /** The connection was lost and is back: read again, events were missed. */
  onReconnect?(): void;
  onError?(error: unknown): void;
}

/** A message of a realtime channel, with the sender the server saw. */
export interface ChannelMessage<T = unknown> {
  data: T;
  from: { id: string; name: string };
  at: string;
}

export interface Channel<T = unknown> {
  readonly name: string;
  /** Returns a function that unsubscribes. */
  subscribe(handler: (message: ChannelMessage<T>) => void): () => void;
  /** Sends any JSON value of at most 8 KiB to every subscriber. */
  publish(data: T): Promise<void>;
}

export interface Collection<T = Record<string, unknown>> {
  readonly name: string;
  /** Calls the handlers as documents change; returns an unsubscribe. */
  subscribe(handlers: CollectionHandlers<T>): () => void;
  create(
    data: T,
    options?: { visibility?: DocumentVisibility },
  ): Promise<Document<T>>;
  get(id: string): Promise<Document<T> | null>;
  list(options?: ListOptions): Promise<DocumentList<T>>;
  update(id: string, patch: MergePatch<T>): Promise<Document<T>>;
  delete(id: string): Promise<void>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** How a chat ended. `usage` is null when the provider reported none. */
export interface ChatDone {
  text: string;
  finishReason: "stop" | "length";
  usage: { inputTokens: number; outputTokens: number } | null;
}

/** The answer of `ai.chat`: iterate it for the pieces of text as they arrive. */
export interface ChatStream extends AsyncIterable<string> {
  readonly done: Promise<ChatDone>;
  text(): Promise<string>;
}

/** The caller's AI tokens used today on this site. */
export interface AiUsage {
  enabled: boolean;
  used: number;
  limit: number;
  resetsAt: string;
  siteUsed?: number;
}

export interface Dropsite {
  auth: {
    user(): Promise<User | null>;
    signIn(options?: { returnTo?: string }): Promise<never>;
    signOut(): Promise<void>;
  };
  db: {
    collection<T = Record<string, unknown>>(name: string): Collection<T>;
  };
  ai: {
    chat(
      messages: ChatMessage[],
      options?: { maxTokens?: number; signal?: AbortSignal },
    ): ChatStream;
    usage(): Promise<AiUsage>;
  };
  realtime: {
    channel<T = unknown>(name: string): Channel<T>;
  };
  files: {
    upload(file: Blob, options?: { name?: string }): Promise<DropsiteFile>;
    get(id: string): Promise<DropsiteFile | null>;
    list(options?: FileListOptions): Promise<FileList>;
    delete(id: string): Promise<void>;
  };
}
