import { fileURLToPath } from "node:url";

/**
 * Where the deployment under test is. Defaults match deploy/docker.
 *
 * CONFORMANCE_TARGET    `aws` for an AWS deployment (deploy/aws/conformance.sh)
 * CONFORMANCE_API_URL   API base URL ending in /v1
 * CONFORMANCE_EDGE      host:port that answers <name>.<apps domain> (requests carry the Host header)
 * CONFORMANCE_APPS      apps domain with port, as in site URLs
 * CONFORMANCE_ADMIN     command prefix for dropsite-server admin commands
 * CONFORMANCE_PROFILE   which settings the deployment runs with (see profiles.ts)
 */
export const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

export const onAws = process.env.CONFORMANCE_TARGET === "aws";

export const config = {
  /** How long the edge may serve the old state after a change. */
  consistencyMs: onAws ? 30_000 : 0,
  apiUrl: (
    process.env.CONFORMANCE_API_URL ?? "http://api.localhost:8080/v1"
  ).replace(/\/+$/, ""),
  edge: process.env.CONFORMANCE_EDGE ?? "127.0.0.1:8080",
  apps: process.env.CONFORMANCE_APPS ?? "apps.localhost:8080",
  admin:
    process.env.CONFORMANCE_ADMIN ??
    `docker compose --project-directory ${repoRoot}deploy/docker -f ${repoRoot}deploy/docker/compose.yaml exec -T server dropsite-server`,
  profile: process.env.CONFORMANCE_PROFILE ?? "default",
  /** The fake model server the Docker run uses as its AI provider. */
  fakeAi: process.env.CONFORMANCE_FAKE_AI ?? "http://127.0.0.1:8090",
  /** Command that prints the server's logs (Docker). */
  logs:
    process.env.CONFORMANCE_LOGS ??
    `docker compose --project-directory ${repoRoot}deploy/docker -f ${repoRoot}deploy/docker/compose.yaml logs --no-color server`,
  cli: process.env.CONFORMANCE_CLI ?? `${repoRoot}packages/cli/dist/bin.js`,
};

export const siteUrl = (name: string) =>
  `${new URL(config.apiUrl).protocol}//${name}.${config.apps}/`;

/** `docker` or `aws`, for an expectation that differs between them. */
export const either = <T>(docker: T, aws: T): T => (onAws ? aws : docker);

const secure = config.apiUrl.startsWith("https:");

/** The cookie names, which take `__Host-` over HTTPS. */
export const COOKIE = {
  session: secure ? "__Host-ds_session" : "ds_session",
  site: secure ? "__Host-ds_site" : "ds_site",
};
