/**
 * Background work for deployments without a long-running process, run by a
 * scheduler (spec/milestone-3/api.md#runtime).
 */
import type { Config } from "./config.js";
import type { Database, Registry, SiteStorage } from "./ports.js";
import { expirePendingFiles } from "./routes/files.js";

/** Expired device codes are kept a day, so a late poll still says they expired. */
const DEVICE_CODE_GRACE_MS = 24 * 60 * 60 * 1000;

export interface MaintenanceDependencies {
  config: Config;
  registry: Registry;
  database: Database;
  storage: SiteStorage;
  clock?: () => Date;
}

export async function runMaintenance(
  deps: MaintenanceDependencies,
): Promise<{ pendingFiles: number; deviceCodes: number }> {
  const clock = deps.clock ?? (() => new Date());
  const pendingFiles = await expirePendingFiles({ ...deps, clock });
  const deviceCodes = await deps.registry.deleteExpiredDeviceCodes({
    before: new Date(clock().getTime() - DEVICE_CODE_GRACE_MS),
  });
  return { pendingFiles, deviceCodes };
}
