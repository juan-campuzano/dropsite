import type { SiteStorage } from "@dropsite/server";

/** SiteStorage adapter for Amazon S3. Not implemented yet. */
export function createStorageS3Adapter(
  _options: Record<string, unknown> = {},
): SiteStorage {
  throw new Error("@dropsite/adapter-storage-s3: not implemented yet");
}
