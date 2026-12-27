# Milestone 3 acceptance criteria

Each criterion is one test. Tests start their title with the criterion's ID.

- **(unit)** runs in CI with no AWS account: the edge functions run in Node
  with a fake store and origin, `storage-s3` against a fake S3 client, and
  the CDK app is checked on its synthesized template.
- **(live)** runs against a real deployment on AWS and Neon, started by the
  operator. CI has no credentials for them. The run's output is attached to the tracking issue.

## Edge (EDGE)

- **M3-EDGE-001** (unit) Given a host with no label, two labels or a name with
  no entry, then the function answers the platform 404.
- **M3-EDGE-002** (unit) Given a public site, then `/`, `/docs/` and
  `/a%20b.txt` are rewritten to the live version's keys, and a path over 900
  bytes to its `_ds/long/` key.
- **M3-EDGE-003** (unit) Given a private site, then a request with no cookie,
  a forged signature, another site's cookie, a previous incarnation's cookie
  or an `iat` older than the window answers `302` to `/_ds/login`, and a valid
  cookie is rewritten to the object.
- **M3-EDGE-004** (unit) Given a client that sends `x-dropsite-host`,
  `x-dropsite-client-ip` or `x-dropsite-visibility`, then the function
  overwrites them.
- **M3-EDGE-005** (unit) Given a missing object, then the origin response
  function answers `308`, the site's `404.html` or the platform 404 as
  [edge.md](edge.md#not-found-lambdaedge) says, and the platform 404 for a
  `404.html` over 1 MB.
- **M3-EDGE-006** (unit) Then the viewer request function is under 10 KB.
- **M3-EDGE-007** (live) Given a finalize, a visibility change and a delete,
  then each is served within 30 seconds.
- **M3-EDGE-008** (live) Given the API function's concurrency set to 0, then a
  public site and a private site with a valid session are still served.

## Storage (STORAGE)

- **M3-STORAGE-001** (unit) Then a presigned upload signs the key, content
  type, length and SHA-256, and expires no later than its deploy.
- **M3-STORAGE-002** (live) Given an upload URL, then a different content, a
  longer body, a shorter body and an altered URL are refused by S3, and
  nothing is staged.
- **M3-STORAGE-003** (unit) Given an activate that fails after copying some
  files, then the previous version stays live, and repeating it succeeds.
- **M3-STORAGE-004** (unit) Given three deploys, then the live and previous
  versions exist and the first is deleted.
- **M3-STORAGE-005** (live) Then no object outside `sites/` can be read
  through the sites distribution or the bucket's URL.
- **M3-STORAGE-006** (unit) Given an entry lost or stale, then `sites sync`
  restores it from the registry.

## API and data (API)

- **M3-API-001** (live) Given a request to the Lambda URL without the origin
  secret, then the answer is `403`.
- **M3-API-002** (unit) Given two server instances finalizing deploys of one
  site at once, then the operations run one at a time.
- **M3-API-003** (unit) Given migrations applied by a role that is not a
  superuser, then the `db-postgres` contract and isolation tests pass as
  `dropsite_app`, which cannot create a role, alter a table, bypass row-level
  security or read a data table without switching role.
- **M3-API-004** (unit) Given a connection the server closed, then the next
  request succeeds on a new one.
- **M3-API-005** (live) Given no traffic for 10 minutes, then the compute is
  suspended, `GET /healthz` leaves it suspended, and the next `GET /v1/me`
  answers `200` within 15 seconds.
- **M3-API-006** (unit) Given a PgBouncer in transaction mode with one server
  connection, then the isolation tests pass for two sites in turn.
- **M3-API-007** (unit) Given the database refuses connections with `53000`,
  then API requests that need it answer `503 service_unavailable`.

## Deployment (DEPLOY)

- **M3-DEPLOY-001** (unit) Then the synthesized template has a private bucket,
  a budget, no database resource and no secret value.
- **M3-DEPLOY-002** (live) Given `deploy/aws/README.md` and a delegated
  domain, then `deploy.sh` ends with a working
  `https://<name>.<apps-domain>/` after `dropsite deploy`.
- **M3-DEPLOY-003** (live) Given the teardown steps, then no billable resource
  of the app remains, on AWS or Neon, except a dump the operator chose to
  keep.

## Milestones 1 and 2 on AWS

The conformance suite runs against the deployment with
`CONFORMANCE_TARGET=aws`, before the instance holds real data, through
`deploy/aws/conformance.sh`, which applies each
[profile](../../packages/conformance/README.md#profiles) to the function. All
criteria apply except these.

**Checked within the consistency window.** A criterion that expects the edge
to reflect a finalize, delete or visibility change "on the next request" asks
it once the 30-second window has passed. M3-EDGE-007 asks from the start and
requires the change within the window.

**Replaced, because S3 receives uploads:**

| Criterion                               | On AWS                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| M1-UPLOAD-001 to 004, 007, M2-FILES-003 | S3 refuses the upload ([storage.md](storage.md#uploads)) and finalize or complete still reports it missing |
| M1-UPLOAD-005, 006, 008, M2-FILES-001   | The upload answers `200`                                                                                   |
| M1-DEPLOY-010, M1-OWN-007               | The upload may succeed; finalize is refused and nothing is served                                          |
| M2-CORS-005                             | The bucket allows any site origin to preflight                                                             |

**Specific to another adapter or to Docker, so not run:** `M1-DEPLOY-019`
(atomicity in `storage-fs`), `M1-FS-*`, `M2-FS-*`, `M1-DOCKER-*`,
`M2-DOCKER-*`, `M2-EDGE-007` (Caddy without its server; M3-EDGE-008 is the AWS
rule). `M2-ACCT-007` and `008` need a mailbox the suite can read and are
skipped.
