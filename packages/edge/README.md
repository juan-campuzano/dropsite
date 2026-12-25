# packages/edge

How a request to `<name>.<apps-domain>` is answered
([spec/milestone-1/edge.md](../../spec/milestone-1/edge.md)).

In the Docker setup the edge is Caddy, configured by
[`deploy/docker/Caddyfile`](../../deploy/docker/Caddyfile) and
[`caddy-entrypoint.sh`](../../deploy/docker/caddy-entrypoint.sh). It reads
site files straight from the sites folder, so the API being down never takes
sites down. `src/` holds the routing helpers the CloudFront Function will
share in milestone 3.

## Tests

`test/caddy.test.ts` checks the edge criteria (`M1-EDGE-001` to `017`) over
HTTP against Caddy, with sites deployed through storage-fs:

```sh
# Starts Caddy itself:
CADDY_BIN="$(command -v caddy)" pnpm --filter @dropsite/edge test

# Or against a running Caddy and the folder it serves:
EDGE_URL=http://127.0.0.1:18080 EDGE_SITES_DIR=/path/to/sites pnpm --filter @dropsite/edge test
```

Caddy must run with `DROPSITE_RESERVED_NAMES=medium`. CI runs the `caddy:2`
image with the repository's Caddyfile in the `edge` job.
