import type { SiteStorage } from "../ports.js";

/**
 * SiteStorage stand-in for tests that never deploy: it stores nothing and
 * records which sites were removed and each visibility it was told.
 */
export function createRecordingStorage(): SiteStorage & {
  removed: string[];
  visibility: Map<string, string>;
} {
  const removed: string[] = [];
  const visibility = new Map<string, string>();
  const unused = () =>
    Promise.reject(new Error("recording storage: not available in this test"));
  return {
    removed,
    visibility,
    listLiveFiles: async () => [],
    signUpload: unused,
    listStagedBlobs: async () => [],
    readStagedBlob: async () => null,
    stageBlob: unused,
    activate: unused,
    discardStaging: async () => {},
    removeSite: async (site) => {
      removed.push(site);
      visibility.delete(site);
    },
    setVisibility: async (site, value) => {
      visibility.set(site, value);
    },
    signFileUpload: unused,
    statFile: async () => null,
    commitFile: unused,
    readFile: async () => null,
    deleteFile: async () => {},
  };
}
