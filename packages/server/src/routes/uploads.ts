import type { ApiApp } from "../app.js";
import { discardBody } from "../body.js";
import { ApiError } from "../errors.js";
import type { Registry, SiteStorage } from "../ports.js";

/**
 * `PUT /uploads/{uploadToken}` for storage adapters whose upload URLs point
 * at the API, such as storage-fs. The token in the URL is the credential:
 * no `Authorization` header (spec/milestone-1/deploy-protocol.md).
 */
export function uploadRoutes(
  api: ApiApp,
  deps: { registry: Registry; storage: SiteStorage; clock: () => Date },
): void {
  const { registry, storage, clock } = deps;

  const isDeployPending = async (site: string, deployId: string) => {
    const deploy = await registry.getDeploy(site, deployId);
    return (
      deploy !== null &&
      deploy.status === "pending" &&
      new Date(deploy.expiresAt).getTime() > clock().getTime()
    );
  };

  api.put("/uploads/:token", async (c) => {
    if (!storage.acceptUpload)
      throw new ApiError("not_found", "No such route.");
    const body =
      c.req.raw.body ??
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.close(),
      });
    try {
      await storage.acceptUpload(c.req.param("token"), body, isDeployPending);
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
