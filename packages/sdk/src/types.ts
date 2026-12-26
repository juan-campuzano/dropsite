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

export interface Collection<T = Record<string, unknown>> {
  readonly name: string;
  create(
    data: T,
    options?: { visibility?: DocumentVisibility },
  ): Promise<Document<T>>;
  get(id: string): Promise<Document<T> | null>;
  list(options?: ListOptions): Promise<DocumentList<T>>;
  update(id: string, patch: MergePatch<T>): Promise<Document<T>>;
  delete(id: string): Promise<void>;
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
  files: {
    upload(file: Blob, options?: { name?: string }): Promise<DropsiteFile>;
    get(id: string): Promise<DropsiteFile | null>;
    list(options?: FileListOptions): Promise<FileList>;
    delete(id: string): Promise<void>;
  };
}
