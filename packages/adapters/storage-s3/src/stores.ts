/**
 * What `storage-s3` needs from the bucket and from the KeyValueStore. The
 * bindings to the AWS SDK implement these; tests use in-memory ones.
 */

export interface StoredObject {
  size: number;
  /** Lowercase hex SHA-256 recorded by the store, when it has one. */
  sha256: string | null;
}

export interface PresignRequest {
  contentType: string;
  size: number;
  /** Lowercase hex. The store refuses other content. */
  sha256: string;
  expiresInSeconds: number;
}

export interface ObjectStore {
  /**
   * A URL that accepts one `PUT` of exactly this content, and the headers the
   * client must send with it.
   */
  presignPut(
    key: string,
    request: PresignRequest,
  ): Promise<{ url: string; headers: Record<string, string> }>;
  head(key: string): Promise<StoredObject | null>;
  /** Every object whose key starts with `prefix`. */
  list(prefix: string): Promise<{ key: string; size: number }[]>;
  /** Copies an object, keeping its checksum and setting how it is served. */
  copy(
    from: string,
    to: string,
    headers: { contentType: string; cacheControl: string },
  ): Promise<void>;
  put(
    key: string,
    body: string | Uint8Array,
    contentType: string,
  ): Promise<void>;
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Deleting a missing key succeeds. */
  delete(keys: string[]): Promise<void>;
}

/** The edge's KeyValueStore. Each write is atomic. */
export interface EdgeStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}
