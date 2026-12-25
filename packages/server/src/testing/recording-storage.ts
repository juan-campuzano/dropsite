import type { SiteStorage } from "../ports.js";

/**
 * SiteStorage stand-in for tests that never deploy: it stores nothing and
 * records which sites were removed.
 */
export function createRecordingStorage(): SiteStorage & { removed: string[] } {
  const removed: string[] = [];
  const unused = () =>
    Promise.reject(new Error("recording storage: not available in this test"));
  return {
    removed,
    listLiveFiles: async () => [],
    signUpload: unused,
    listStagedBlobs: async () => [],
    activate: unused,
    discardStaging: async () => {},
    removeSite: async (site) => {
      removed.push(site);
    },
  };
}
