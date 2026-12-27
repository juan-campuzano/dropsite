# packages/edge

How a request to `<name>.<apps-domain>` is answered
([spec/milestone-1/edge.md](../../spec/milestone-1/edge.md),
[spec/milestone-2/edge.md](../../spec/milestone-2/edge.md)).

In the Docker setup the edge is Caddy, configured by
[`deploy/docker/Caddyfile`](../../deploy/docker/Caddyfile) and
[`caddy-entrypoint.sh`](../../deploy/docker/caddy-entrypoint.sh). It reads
site files straight from the sites folder, so the API being down never takes
sites down.

On AWS the edge is CloudFront
([spec/milestone-3/edge.md](../../spec/milestone-3/edge.md)):

| File                               | Runs as                                                      |
| ---------------------------------- | ------------------------------------------------------------ |
| `cloudfront/viewer-request.js`     | CloudFront Function, viewer request on `sites`               |
| `cloudfront/viewer-response.js`    | CloudFront Function, viewer response on the default behavior |
| `cloudfront/api-viewer-request.js` | CloudFront Function, viewer request on `api`                 |
| `lambda-edge/not-found.mjs`        | Lambda@Edge, origin response (deployed via `handler.mjs`)    |

The deploy replaces `__APPS_DOMAIN__` in the functions. The viewer request
function sets `x-dropsite-host`, `x-dropsite-client-ip`,
`x-dropsite-visibility`, `x-dropsite-path` and `x-dropsite-query`, so the
distribution's origin requests must forward them. It moves the query string of
a site file into `x-dropsite-query`, as S3 would read it as its own
parameters. `test/cloudfront.test.ts` runs all of them in
Node (`M3-EDGE-001` to `006`).

## Tests

`test/caddy.test.ts` checks the edge criteria (`M1-EDGE-*`, `M2-EDGE-*` and
the visibility and sign-in criteria that need the edge) over HTTP against
Caddy, with sites deployed through storage-fs. The test runs the dropsite API
and its edge-check endpoint itself on ports 18301 and 18302
(`EDGE_API_PORT`, `EDGE_CHECK_PORT`), so Caddy must point `DROPSITE_SERVER`
and `DROPSITE_EDGE_CHECK` at them:

```sh
# Starts Caddy itself:
CADDY_BIN="$(command -v caddy)" pnpm --filter @dropsite/edge test

# Or against a running Caddy (with DROPSITE_SERVER=127.0.0.1:18301 and
# DROPSITE_EDGE_CHECK=127.0.0.1:18302) and the folder it serves:
EDGE_URL=http://127.0.0.1:18080 EDGE_SITES_DIR=/path/to/sites pnpm --filter @dropsite/edge test
```

Caddy must run with `DROPSITE_RESERVED_NAMES=medium`. CI runs the `caddy:2`
image with the repository's Caddyfile in the `edge` job.
