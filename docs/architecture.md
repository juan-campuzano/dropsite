# Architecture (milestone 1)

dropsite turns a folder into a site at `<name>.<apps-domain>`. Milestone 1
ships the deploy path on a single machine with Docker. This page describes how
it is built; the behavior itself is specified in
[spec/milestone-1](../spec/milestone-1/README.md).

```
  dropsite CLI ──HTTPS──▶ Caddy ──▶ dropsite-server ──▶ Postgres (registry)
                            │              │
   browser ──▶ <name>.apps ─┘              └──▶ sites volume (storage-fs)
                            ▲                         │
                            └──────── reads ──────────┘
```

## The contract and the adapters

The HTTP API in [`spec/openapi.yaml`](../spec/openapi.yaml) is the contract.
The CLI, and later the SDK and the mobile app, talk only to it. The server core
in `packages/server` implements the API with Hono and depends on interfaces,
not on providers ([`ports.ts`](../packages/server/src/ports.ts)):

| Port          | Milestone 1 adapter                       | Holds                                                                       |
| ------------- | ----------------------------------------- | --------------------------------------------------------------------------- |
| `Registry`    | `db-postgres` (memory one for unit tests) | users, token hashes, sites and name cooldowns, deploys, rate-limit counters |
| `SiteStorage` | `storage-fs` (memory one for unit tests)  | uploads, the content-addressed blobs, the live file tree of each site       |

`packages/server-node` wires the core to these two adapters and is the
`dropsite-server` program in the Docker image. Milestone 3 adds AWS adapters
(DynamoDB or Postgres on RDS, S3, CloudFront) behind the same ports.

Every `Registry` implementation must pass the shared contract tests in
`@dropsite/server/testing`, and the conformance suite in
`packages/conformance` checks a whole deployment against the acceptance
criteria and the OpenAPI file.

## Requests through the API

`createApp` adds to every response a request id (`X-Request-Id`, also in error
bodies and logs) and `Cache-Control: no-store`, and turns every failure into
the documented error body. Routes run their checks in the order the spec
fixes: authentication, ownership, rate limits, body size, schema, then the
rest. A site that belongs to someone else answers exactly like a site that
doesn't exist.

Logs carry the method, the path with any upload token removed, the status
and the request id; never headers, query strings, bodies or tokens.

## Edge routing

Caddy answers every request on port 8080:

- `api.<domain>` goes to `dropsite-server`.
- `<name>.<apps-domain>` is served by Caddy straight from
  `/srv/sites/<name>/current/`, following
  [edge.md](../spec/milestone-1/edge.md): one label only, reserved and
  unknown names get the same platform 404, folders serve `index.html`, the
  site's `404.html` is used for missing files, and response headers come from
  a fixed table.

Sites never go through the API: when the server or Postgres is down, sites are
still served. `caddy-entrypoint.sh` derives what the Caddyfile cannot compute
(the label count of the apps domain, the API host, the reserved-name pattern)
from the same `DROPSITE_*` settings the server reads.

## The deploy protocol

A deploy replaces all of a site's files in three steps
([deploy-protocol.md](../spec/milestone-1/deploy-protocol.md)):

1. **Create.** The CLI sends the manifest: every file's path, SHA-256 and size.
   The server supersedes any pending deploy of the site and answers with an
   upload URL for each hash the live version doesn't already have. Unchanged
   files and renames cost nothing.
2. **Upload.** Each URL carries an HMAC-signed token that binds the site,
   deploy, hash, size and expiry. The server streams the body to the deploy's
   staging folder, stops reading past the bound size, and keeps the blob only
   if its length and hash match.
3. **Finalize.** The server checks that every blob is staged or live, switches
   the files, and records the deploy as live.

### The atomic switch in storage-fs

```
/srv/sites/<name>/
  current -> versions/<deployId>      symbolic link
  versions/<deployId>/<path...>       hard links into blobs/
  manifests/<deployId>.json           the version's file list (not served)
  staging/<deployId>/<hash>           uploads of a pending deploy
  blobs/<hash>                        content-addressed store
```

Finalize builds `versions/<deployId>` from hard links, then renames a new
symbolic link over `current`. A rename is atomic, so a visitor gets either the
old version or the new one, never a mix. Old versions and unreferenced blobs
are removed ten seconds later, so requests that already resolved the old link
can finish. Deleting a site renames its folder into `/srv/sites/.trash/` (one
step, so the edge stops serving it at once) and removes it in the background.

### Ordering and concurrency

- Claims rely on a partial unique index on live site names, and lock the
  claimant's user row so the 20-site limit holds under concurrent claims.
- A partial unique index allows one pending deploy per site.
- Creating, finalizing and deleting deploys of one site run one at a time
  inside the server process (a keyed mutex), so the file switch and the
  registry change can't interleave: a create cannot supersede a deploy between
  its checks and its switch, and a delete cannot land between a switch and its
  record. This assumes one server process, which is how the Docker setup
  runs. Running several server replicas needs a database lock per site
  instead; milestone 3 will add it.

## Clients

The CLI (`packages/cli`) has no runtime dependencies. It hashes files with
streams, uploads eight at a time, retries network errors and `5xx` answers
three times with backoff, honours short `Retry-After` values, and prints only
the result on stdout (or one JSON object with `--json`), so scripts and coding
agents can use it without parsing prose.

## Testing

| Level        | Where                         | Runs against                                                                      |
| ------------ | ----------------------------- | --------------------------------------------------------------------------------- |
| Unit and API | `packages/*/test`             | in-memory registry and storage, real Postgres for db-postgres, Caddy for the edge |
| Conformance  | `packages/conformance`        | the Docker setup over HTTP, every API response checked against the OpenAPI file   |
| Docker       | `deploy/docker/smoke-test.sh` | the Compose stack: restarts, Postgres and server stopped                          |

`pnpm check:criteria` fails CI unless every acceptance criterion has a test.
