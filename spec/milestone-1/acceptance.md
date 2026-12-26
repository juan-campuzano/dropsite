# Milestone 1 acceptance criteria

Each criterion is one test. Tests start their title with the criterion's ID.
API and edge criteria run in the conformance suite against a live deployment
(the Docker setup in CI). CLI criteria run the built CLI against the same
deployment. Adapter criteria run against the adapter directly.

Unless a criterion says otherwise:

- "Ana" and "Ben" are two users, each with a valid access token.
- "a site" is a site owned by Ana. Requests are made with Ana's token.
- Limits are the defaults from [limits-and-errors.md](limits-and-errors.md).
- Every API response is validated against `spec/openapi.yaml`: status code,
  headers listed there, and body schema. A response that does not match fails
  the test even if the assertion below passes.

## Authentication (AUTH)

- **M1-AUTH-001** Given no `Authorization` header, when calling `GET /sites`,
  then the answer is `401 unauthenticated` with a `WWW-Authenticate: Bearer`
  header.
- **M1-AUTH-002** Given a token that was never issued, when calling `GET /me`,
  then the answer is `401 unauthenticated`, with the same body shape and message
  as M1-AUTH-001.
- **M1-AUTH-003** Given Ana's token is revoked with the admin command, when
  calling `GET /me` with it, then the answer is `401 unauthenticated`.
- **M1-AUTH-004** Given Ana's valid token, when calling `GET /me`, then the
  answer is `200` with Ana's `id`, `name` and `email`.
- **M1-AUTH-005** Given any authenticated API response, then it carries
  `Cache-Control: no-store` and an `X-Request-Id` header.
- **M1-AUTH-006** Given `tokens create` runs, then the printed token matches
  `^ds_pat_[A-Za-z0-9_-]{43}$`, and the registry stores no column that equals
  the token (adapter test on `db-postgres`).

## Names (NAME)

- **M1-NAME-001** When claiming each of `abc`, `my-site`, `a1-b2-c3` and a
  63-character valid name, then each answer is `201`.
- **M1-NAME-002** When claiming each of `ab`, a 64-character name, `-abc`,
  `abc-`, `a--b`, `xn--abc`, `My-Site`, `my_site`, `my.site`, `café` and the
  empty string, then each answer is `400 invalid_site_name`.
- **M1-NAME-003** Given the server runs with
  `DROPSITE_RATE_CLAIMS_PER_HOUR=100`, when claiming each built-in reserved
  name, then each answer is `409 site_name_reserved`.
- **M1-NAME-004** Given the server runs with `DROPSITE_RESERVED_NAMES=medium`,
  when claiming `medium`, then the answer is `409 site_name_reserved`.
- **M1-NAME-005** Given Ana owns `shared-name`, when Ben claims `shared-name`,
  then the answer is `409 site_name_taken`.
- **M1-NAME-006** Given Ana owns `my-site`, when Ana claims `my-site` again,
  then the answer is `200` with the same site, and Ana still owns one site.
- **M1-NAME-007** Given 10 concurrent claims of the same free name by Ana and
  Ben, then exactly one answer is `201` and every other answer is `200` (same
  claimant) or `409 site_name_taken` (other claimant).
- **M1-NAME-008** Given the server runs with
  `DROPSITE_RATE_CLAIMS_PER_HOUR=100` and Ana owns 20 sites, when Ana claims
  another free name, then the answer is `403 site_limit_reached` with
  `details.max` = 20.
- M1-NAME-009 (removed in milestone 2: new sites are private by default.
  M2-VIS-001 to M2-VIS-003 replace it.)
- **M1-NAME-010** Given a new site, then its `visibility` is `private`
  (`public` before milestone 2), its
  `liveDeployId` is `null`, and its `url` is
  `<scheme>://<name>.<apps-domain>[:<port>]/`.

## Ownership and sites (OWN)

- **M1-OWN-001** Given Ana owns `ana-site`, when Ben calls `GET`,
  `DELETE /sites/ana-site`, `POST /sites/ana-site/deploys`,
  `GET /sites/ana-site/deploys` and finalize on one of its deploys, then every
  answer is `404 site_not_found`, identical to the answer for a name nobody
  owns.
- **M1-OWN-002** Given Ana owns 3 sites and Ben owns 2, when Ana calls
  `GET /sites`, then exactly Ana's 3 sites are listed.
- **M1-OWN-003** Given a live site, when Ana deletes it, then the answer is
  `204`, the next request to the site's URL gets the platform 404, and
  `GET /sites/<name>` answers `404 site_not_found`.
- **M1-OWN-004** Given Ana deleted `gone-site` less than 30 days ago, when Ben
  claims `gone-site`, then the answer is `409 site_name_unavailable`; when Ana
  claims it, then the answer is `201`.
- **M1-OWN-005** Given Ana deleted `old-site` more than 30 days ago (clock
  advanced in the test, or cooldown set to 0 days), when Ben claims `old-site`,
  then the answer is `201`.
- **M1-OWN-006** Given the server runs with
  `DROPSITE_RATE_CLAIMS_PER_HOUR=100`, Ana owns 20 sites and deletes one, when
  Ana claims a new name, then the answer is `201`.
- **M1-OWN-007** Given a site with a pending deploy, when Ana deletes the site,
  then that deploy's upload URLs answer `410 upload_expired` or
  `403 invalid_upload_token`, and no file of it is ever served.

## Deploys (DEPLOY)

- **M1-DEPLOY-001** Given a site with no live deploy, when Ana creates a deploy
  with `index.html` and `app.js`, uploads both blobs and finalizes, then
  finalize answers `200` with status `finalized`, the site's `liveDeployId` is
  the deploy id, and both files are served at the site URL with their exact
  bytes.
- **M1-DEPLOY-002** Given a manifest where two paths share one hash, then the
  create response has exactly one upload for that hash.
- **M1-DEPLOY-003** Given a live deploy, when Ana deploys the same manifest
  again, then the create response has no uploads, and finalize answers `200`.
- **M1-DEPLOY-004** Given a live deploy with files A, B and C, when Ana deploys
  A unchanged, B changed and a new file D, then the create response has uploads
  exactly for the new hashes of B and D.
- **M1-DEPLOY-005** Given the deploy in M1-DEPLOY-004 is finalized, then A, B
  (new content) and D are served, and C answers not found.
- **M1-DEPLOY-006** Given a live deploy, when Ana deploys a manifest that only
  renames `a.txt` to `b.txt`, then there are no uploads, and after finalize
  `b.txt` is served with the old content and `a.txt` answers not found.
- **M1-DEPLOY-007** Given a pending deploy with one blob not uploaded, when Ana
  finalizes, then the answer is `409 deploy_incomplete` with that hash in
  `details.missing`, the deploy is still `pending`, and the live site is
  unchanged.
- **M1-DEPLOY-008** Given the situation in M1-DEPLOY-007, when Ana uploads the
  missing blob and finalizes again, then the answer is `200`.
- **M1-DEPLOY-009** Given a finalized deploy, when Ana finalizes it again, then
  the answer is `200` with the same deploy, and the live site is unchanged.
- **M1-DEPLOY-010** Given pending deploy P1, when Ana creates deploy P2 for the
  same site, then P1's status is `superseded`, uploads to P1's URLs answer
  `410 upload_expired`, and finalizing P1 answers `409 deploy_not_pending`.
- **M1-DEPLOY-011** Given a pending deploy whose `expiresAt` has passed (TTL set
  to a few seconds in the test), when Ana finalizes it, then the answer is
  `409 deploy_not_pending` and `GET` shows status `expired`.
- **M1-DEPLOY-012** Given two concurrent finalize calls for the same complete
  pending deploy, then both answer `200` and the deploy appears once in the
  history as `finalized`.
- **M1-DEPLOY-013** Given a site with deploys D1 (finalized), D2 (superseded)
  and D3 (finalized), when Ana lists deploys, then they come newest first with
  correct statuses, `createdBy` is Ana's id, and only D3 is the site's
  `liveDeployId`.
- **M1-DEPLOY-014** Given 25 deploys on a site, when Ana lists deploys with
  `limit=10`, then following `nextCursor` returns all 25 exactly once, and the
  last page has no `nextCursor`.
- **M1-DEPLOY-015** Given a deploy id of another site of Ana's, when Ana calls
  `GET` or finalize on it under the wrong site, then the answer is
  `404 deploy_not_found`.
- **M1-DEPLOY-016** Given a manifest with a path listed twice, then create
  answers `400 duplicate_path` with the path in `details`.
- **M1-DEPLOY-017** Given a manifest with an empty `files` array, then create
  answers `400 invalid_request`.
- **M1-DEPLOY-018** Given a manifest entry whose `hash` is uppercase, has 63
  characters, or is not hex, then create answers `400 invalid_request`.
- **M1-DEPLOY-019** Given a site whose live deploy is being replaced, while a
  client requests `index.html` and `app.js` in a loop during finalize, then
  every pair of responses comes from one version: no mix of old and new, and no
  `404` for a file present in both (`storage-fs` only).

## Paths (PATH)

- **M1-PATH-001** For each of these paths, create answers `400 invalid_path`
  with the matching `details.reason`: `/index.html` (`absolute`), `a//b`
  (`empty_segment`), `a/` (`empty_segment`), `./a` and `a/./b` (`dot_segment`),
  `../a` and `a/../b` (`dot_segment`), `a\b` (`backslash`), a path with U+0000,
  U+001F or U+007F (`control_character`), a 1,025-byte path (`too_long`), a
  256-byte segment (`segment_too_long`), `_ds/x` (`reserved_prefix`).
- **M1-PATH-002** These paths are accepted, and each is served at the URL with
  the same path (percent-encoded where needed): `.well-known/security.txt`,
  `assets/Logo.PNG`, `docs/español.html` (requested as
  `/docs/espa%C3%B1ol.html`), a 1,024-byte path, and `_dsx/a.txt`.
- **M1-PATH-003** Given `Index.html` and `index.html` in one manifest, then both
  are accepted as different files.

## Uploads (UPLOAD)

- **M1-UPLOAD-001** Given an upload URL, when its blob is sent with a body
  whose SHA-256 differs, then the answer is `422 hash_mismatch` and finalize
  still reports the hash as missing.
- **M1-UPLOAD-002** Given an upload URL, when a body longer than the bound size
  is sent, then the answer is `422 size_mismatch`, and the server stops reading
  at the bound size plus at most one buffer.
- **M1-UPLOAD-003** Given an upload URL, when a body shorter than the bound size
  is sent, then the answer is `422 size_mismatch`.
- **M1-UPLOAD-004** Given an upload URL with one character of its token
  changed, then the answer is `403 invalid_upload_token`.
- **M1-UPLOAD-005** Given a successful upload, when the same blob is sent again
  to the same URL, then the answer is `204`.
- **M1-UPLOAD-006** Given an upload URL, when it is used with the headers from
  the create response and no `Authorization` header, then the answer is `204`.
- **M1-UPLOAD-007** Given an upload URL for deploy P on site S, then it cannot
  be used to write a blob for any other deploy, site, hash or size (any such
  attempt answers `403` or `422`, and nothing is staged).
- **M1-UPLOAD-008** Given a zero-byte file in the manifest, then its upload
  with an empty body answers `204`, and the file is served with
  `Content-Length: 0`.

## Limits (LIMIT)

- **M1-LIMIT-001** Given a manifest with 2,001 entries, then create answers
  `413 too_many_files` with `details.max` = 2000; with 2,000 entries it answers
  `201`.
- **M1-LIMIT-002** Given a manifest entry of 10,485,761 bytes, then create
  answers `413 file_too_large` with that path in `details.path`; at
  10,485,760 bytes it answers `201`.
- **M1-LIMIT-003** Given a manifest whose sizes add up to 52,428,801 bytes, then
  create answers `413 site_too_large`; at 52,428,800 it answers `201`.
- **M1-LIMIT-004** Given a request body over 4 MiB, then create answers
  `413 payload_too_large`.
- **M1-LIMIT-005** Given `DROPSITE_RATE_DEPLOYS_PER_HOUR=3`, when Ana creates 4
  deploys within an hour, then the fourth answers `429 rate_limited` with a
  positive integer `Retry-After`.
- **M1-LIMIT-006** Given `DROPSITE_RATE_CLAIMS_PER_HOUR=2`, when Ana claims 3
  new names within an hour, then the third answers `429 rate_limited`.
- **M1-LIMIT-007** Given `DROPSITE_MAX_FILE_BYTES=1024`, when a 1,025-byte file
  is in the manifest, then create answers `413 file_too_large` with
  `details.max` = 1024.
- **M1-LIMIT-008** Given any error response, then its body has `error.code`,
  `error.message` and `error.requestId`, and `error.requestId` equals the
  `X-Request-Id` header.

## Edge (EDGE)

- **M1-EDGE-001** Given a live site with `index.html`, when requesting `/`,
  then the answer is `200` with the file's bytes and
  `Content-Type: text/html; charset=utf-8`.
- **M1-EDGE-002** Given `docs/index.html`, when requesting `/docs/`, then it is
  served; when requesting `/docs?x=1`, then the answer is `308` with
  `Location: /docs/?x=1`.
- **M1-EDGE-003** Given a live site without the requested file and without
  `404.html`, then the answer is the platform 404.
- **M1-EDGE-004** Given a live site with `404.html`, when requesting a missing
  file, then the answer is `404` with the bytes of `404.html`.
- **M1-EDGE-005** When requesting a reserved name, an invalid label, an
  unclaimed name, a claimed name with no deploy and a deleted site, then all
  five answers are `404` with byte-identical bodies.
- **M1-EDGE-006** When requesting `x.<site>.<apps-domain>`, then the answer is
  `404` and no file of `<site>` is returned.
- **M1-EDGE-007** When requesting `/%2e%2e/%2e%2e/etc/passwd`,
  `/..%2f..%2fetc/passwd`, `/a/%2e%2e/index.html` and a path with `%00`, then
  each answer is `404` and never contains a file outside the site.
- **M1-EDGE-008** Given a live site, when requesting `/_ds/` and
  `/_ds/nothing` (`/_ds/callback` before milestone 2, which made it a
  platform route), then each answer is the platform 404.
- **M1-EDGE-009** When sending `POST`, `PUT` and `DELETE` to a site, then each
  answer is `405` with `Allow: GET, HEAD`.
- **M1-EDGE-010** When sending `HEAD /`, then the status and headers equal
  those of `GET /` and the body is empty.
- **M1-EDGE-011** For a sample of one file per extension in the
  [Content-Type table](edge.md#4-response-headers) plus one unknown extension,
  then each `Content-Type` matches the table, and the unknown one is
  `application/octet-stream`.
- **M1-EDGE-012** Given any edge response (200, 308, 404, 405), then it has
  `X-Content-Type-Options: nosniff` and
  `Referrer-Policy: strict-origin-when-cross-origin`, and no `Set-Cookie`.
- **M1-EDGE-013** Given an HTML file, then it is served with
  `Cache-Control: no-cache`; given a `.css` file, with
  `Cache-Control: public, max-age=60`.
- **M1-EDGE-014** Given a served file's `ETag`, when requesting it with
  `If-None-Match: <etag>`, then the answer is `304`; after a deploy that changes
  the file, the same request answers `200` with the new bytes.
- **M1-EDGE-015** Given a request with `Host: MY-SITE.APPS.LOCALHOST:8080`, then
  it is served as `my-site`.
- **M1-EDGE-016** Given the API server is stopped, when requesting a live site,
  then it is still served.
- **M1-EDGE-017** Given a directory `docs/` with no `index.html`, when
  requesting `/docs/`, then the answer is not found, with no directory listing.

## CLI (CLI)

CLI tests run the built binary with a temporary config directory, no terminal
on stdin unless stated, and the deployment's API URL.

- **M1-CLI-001** Given a valid token on stdin, when running
  `dropsite login --with-token --api-url <url>`, then the exit code is 0 and the
  config file contains the API URL and token, with mode `0600` on Linux and
  macOS. (Since milestone 2 the token goes to the OS keychain when there is
  one; this criterion runs with `DROPSITE_CREDENTIAL_STORE=file`, as in CI.)
- **M1-CLI-002** Given an invalid token, when running `dropsite login
--with-token`, then the exit code is 3 and no config file is written or
  changed.
- **M1-CLI-003** Given no stored token and no `DROPSITE_TOKEN`, when running
  `dropsite ls`, then the exit code is 3 and stderr explains how to log in.
- **M1-CLI-004** Given `DROPSITE_TOKEN` set to Ben's token and Ana's token
  stored, when running `dropsite ls --json`, then Ben's sites are listed.
- **M1-CLI-005** Given a folder with `index.html` and `css/site.css`, when
  running `dropsite deploy <folder> --site cli-site`, then the exit code is 0,
  stdout is exactly the site URL and a newline, and both files are served.
- **M1-CLI-006** Given M1-CLI-005 was run, when it runs again with no changes
  and `--json`, then `uploaded` is 0 and the exit code is 0.
- **M1-CLI-007** Given a folder containing `.git/config`, `node_modules/x.js`,
  `.env`, `.DS_Store`, `dropsite.json`, `.well-known/security.txt` and a
  symbolic link, when deploying it, then only `.well-known/security.txt` and the
  regular files are in the manifest, and stderr warns about the symbolic link.
- **M1-CLI-008** Given a folder whose `dropsite.json` says
  `{"site": "conf-site", "dir": "dist"}`, when running `dropsite deploy` from
  that folder, then the contents of `dist/` are deployed to `conf-site`.
- **M1-CLI-009** Given no `--site` and no `dropsite.json`, when running
  `dropsite deploy <folder>`, then the exit code is 2 and, with `--json`, the
  error code is `no_site`.
- **M1-CLI-010** Given Ben owns `bens-site`, when Ana runs
  `dropsite deploy <folder> --site bens-site`, then the exit code is 1 and the
  error code is `site_name_taken`.
- **M1-CLI-011** Given a folder with a 10,485,761-byte file, when deploying it,
  then the exit code is 1, the error code is `file_too_large`, it names the
  file, and no deploy was created on the server.
- **M1-CLI-012** Given an empty folder, when deploying it, then the exit code is
  1 and the error code is `nothing_to_deploy`.
- **M1-CLI-013** Given a folder without `index.html`, when deploying it, then it
  succeeds and stderr warns about the missing `index.html`.
- **M1-CLI-014** Given an empty folder, when running `dropsite init new-site`,
  then the exit code is 0, `dropsite.json` is `{"site": "new-site"}`, an
  `index.html` exists, and `new-site` is claimed by the caller.
- **M1-CLI-015** Given a folder with an existing `index.html`, when running
  `dropsite init`, then `index.html` is unchanged.
- **M1-CLI-016** Given `dropsite.json` with `{"site": "a-site"}`, when running
  `dropsite init b-site` without `--force`, then the exit code is 2 and nothing
  changes locally or on the server.
- **M1-CLI-017** Given Ana owns `rm-site`, when running `dropsite rm rm-site`
  without `--yes` and without a terminal, then the exit code is 2 and the site
  still exists; with `--yes`, the exit code is 0 and the site is deleted.
- **M1-CLI-018** Given the API answers `503` twice and then `200` for create,
  when deploying, then the deploy succeeds (retry rules). Given it answers
  `400`, then the CLI does not retry.
- **M1-CLI-019** Given a file changes between hashing and upload (test hook),
  then the CLI exits 1 with a message to run the deploy again, and the live
  site is unchanged.
- **M1-CLI-020** Given any command run with `--json` that fails, then stdout is
  one JSON object with `error.code` and `error.message`, and nothing else.
- **M1-CLI-021** Given `dropsite login` succeeded, then neither stdout nor
  stderr contains the token.
- **M1-CLI-022** Given an unknown command or flag, then the exit code is 2 and
  stderr shows usage.

## Storage adapter (STORAGE-FS)

- **M1-FS-001** Given a site with a live deploy, when a new deploy is activated,
  then `current` points at the new version through a single rename, verified by
  checking that `current` always resolves to a complete version while
  activation runs in a loop.
- **M1-FS-002** Given a deploy is activated, then blobs and versions that no
  live deploy references are removed within one minute, and blobs still
  referenced are kept.
- **M1-FS-003** Given a path that would resolve outside the site folder (a
  crafted manifest passed to the adapter directly, bypassing API validation),
  then the adapter refuses it and writes nothing outside the site folder.

## Docker deployment (DOCKER)

- **M1-DOCKER-001** Given a clean checkout, when running `docker compose up` in
  `deploy/docker` with `.env` created from `.env.example` and the secrets
  set (`DROPSITE_UPLOAD_SECRET` and `POSTGRES_PASSWORD`, plus
  `DROPSITE_AUTH_SECRET` since milestone 2), then within 60 seconds
  `GET /healthz` answers `200`.
- **M1-DOCKER-002** Given a running setup, when following the "First run"
  steps of [docker.md](docker.md) with a sample folder, then the site is served
  at `http://<name>.apps.localhost:8080/`.
- **M1-DOCKER-003** Given `DROPSITE_UPLOAD_SECRET` is unset or shorter than 32
  bytes, when the server starts, then it exits with a non-zero code and a
  message naming the setting.
- **M1-DOCKER-004** Given the setup is restarted with `docker compose down` and
  `up` (volumes kept), then all sites, users and tokens still work.
- **M1-DOCKER-005** Given Postgres is stopped, then `GET /healthz` answers
  `503`, and live sites are still served.
