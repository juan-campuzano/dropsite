import type { SiteStorage } from "@dropsite/server";

/** SiteStorage adapter for the local file system. Not implemented yet. */
export function createStorageFsAdapter(_options: Record<string, unknown> = {}): SiteStorage {
  throw new Error("@dropsite/adapter-storage-fs: not implemented yet");
}
