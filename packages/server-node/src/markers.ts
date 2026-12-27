import type { PostgresRegistry } from "@dropsite/adapter-db-postgres";
import type { Logger, SiteStorage } from "@dropsite/server";

/**
 * Brings every site's `public` marker in line with its visibility, so a
 * milestone 1 sites volume keeps serving its (public) sites after the
 * upgrade (spec/milestone-2/docker.md#migration-from-milestone-1).
 * `setVisibility` is idempotent, so this runs on every start.
 */
export async function syncVisibilityMarkers(
  registry: Pick<PostgresRegistry, "listSiteVisibilities">,
  storage: Pick<SiteStorage, "setVisibility">,
  logger: Logger,
): Promise<void> {
  const sites = await registry.listSiteVisibilities();
  for (const site of sites)
    await storage.setVisibility(site.name, site.visibility, site.id);
  logger.info("visibility_markers_synced", { sites: sites.length });
}
