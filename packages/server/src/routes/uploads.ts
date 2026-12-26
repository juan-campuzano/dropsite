import type { ApiApp } from "../app.js";
import { discardBody } from "../body.js";
import { ApiError } from "../errors.js";
import type {
  Database,
  Registry,
  SiteStorage,
  UploadTarget,
} from "../ports.js";
import type { Config } from "../config.js";
import { siteOrigin } from "../names.js";

/**
 * `PUT /uploads/{uploadToken}` for storage adapters whose upload URLs point
 * at the API, such as storage-fs. The token in the URL is the credential:
 * no `Authorization` header (spec/milestone-1/deploy-protocol.md).
 */
export function uploadRoutes(
  api: ApiApp,
  deps: {
    config: Config;
    registry: Registry;
    database: Database;
    storage: SiteStorage;
    clock: () => Date;
  },
): void {
  const { config, registry, database, storage, clock } = deps;

  const isPending = async (target: UploadTarget) => {
    if (target.kind === "deploy") {
      const deploy = await registry.getDeploy(target.site, target.deployId);
      return (
        deploy !== null &&
        deploy.status === "pending" &&
        new Date(deploy.expiresAt).getTime() > clock().getTime()
      );
    }
    // A user file: still pending, unexpired, on the site's current incarnation.
    const site = await registry.getSite(target.site);
    if (!site || site.id !== target.siteId) return false;
    const file = await database.getFile(
      { siteId: site.id, userId: null, isSiteOwner: true },
      target.fileId,
    );
    return (
      file !== null &&
      file.status === "pending" &&
      new Date(file.createdAt).getTime() +
        config.limits.pendingFileTtlSeconds * 1000 >
        clock().getTime()
    );
  };

  /** The site origin allowed to upload with this token: only for user files. */
  const allowedOrigin = (token: string): string | null => {
    const target = storage.uploadTarget?.(token);
    return target?.kind === "file"
      ? siteOrigin(target.site, config.apiOrigin, config.appsDomain)
      : null;
  };

  // CORS for user-file uploads from the bound site's pages
  // (spec/milestone-2/site-sign-in.md#cors-on-the-api). Deploy uploads get none.
  api.options("/uploads/:token", (c) => {
    const allowed = allowedOrigin(c.req.param("token"));
    const origin = c.req.header("origin");
    c.header("Vary", "Origin");
    if (!allowed || origin !== allowed) {
      throw new ApiError(
        "origin_not_allowed",
        "Only the site's own pages may upload with this URL from a browser.",
      );
    }
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Access-Control-Allow-Methods", "PUT");
    c.header("Access-Control-Allow-Headers", "Content-Type");
    c.header("Access-Control-Max-Age", "600");
    return c.body(null, 204);
  });

  api.put("/uploads/:token", async (c) => {
    if (!storage.acceptUpload)
      throw new ApiError("not_found", "No such route.");
    const origin = c.req.header("origin");
    const allowed = allowedOrigin(c.req.param("token"));
    if (allowed) c.header("Vary", "Origin");
    if (allowed && origin === allowed)
      c.header("Access-Control-Allow-Origin", origin);
    const body =
      c.req.raw.body ??
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.close(),
      });
    try {
      await storage.acceptUpload(c.req.param("token"), body, isPending);
    } catch (error) {
      // A refused upload leaves its body unread past the point of refusal
      // (the adapter releases it): drop the rest so the connection stays
      // usable behind a reverse proxy.
      discardBody(body);
      throw error;
    }
    return c.body(null, 204);
  });
}
