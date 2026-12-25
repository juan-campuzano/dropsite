# Security (milestone 1)

What milestone 1 protects, how, and what it leaves for later milestones. Read
this before you run dropsite for other people.

## What is protected

| Asset                            | Threat                                                              |
| -------------------------------- | ------------------------------------------------------------------- |
| Access tokens                    | Theft from the database, logs or the CLI's config file              |
| A user's sites                   | Someone else deploying to, reading the history of, or deleting them |
| Visitors of a deleted site's URL | Someone else taking the name and serving different content          |
| The server's file system         | Paths in manifests or URLs that reach outside a site's folder       |
| Service availability             | One user exhausting storage, requests or names                      |

## Tokens

- Personal access tokens are `ds_pat_` plus 32 random bytes. The prefix lets
  secret scanners find leaked tokens.
- The registry stores only the SHA-256 of each token. A test scans every
  column of every table for the token itself.
- Only the operator creates and revokes tokens, with `dropsite-server`
  inside the container. A revoked token fails on the next request.
- Missing, malformed, unknown and revoked tokens all get the same `401`, so
  the answer doesn't tell an attacker which case they hit. A malformed token is
  rejected before any database lookup.
- The server never logs tokens, upload tokens or `Authorization` headers. The
  upload token is removed from logged paths.
- The CLI stores its token in a file with mode `0600` and never prints it.
  Milestone 2 moves it to the OS keychain.

## Upload URLs

Upload URLs carry a token signed with HMAC-SHA256 under
`DROPSITE_UPLOAD_SECRET` (at least 32 bytes; the server refuses to start
otherwise). The token binds the site, the deploy, the blob's hash and size,
and an expiry, and the signature covers its exact text, so changing any
character makes it invalid. Even with a valid token, an upload is kept only if
its length and SHA-256 match, and only while its deploy is pending: a
superseded, expired or deleted deploy refuses uploads.

## Ownership and names

- Every operation on a site checks that the caller owns it. Another user's
  site answers exactly like a missing one (`404 site_not_found`), so the API
  doesn't reveal who owns a name.
- Names are checked against strict rules (no `--`, so no punycode look-alikes)
  and a reserved list that includes names like `admin`, `login` and `api`;
  operators can add more.
- **Name cooldown.** After a site is deleted, only its previous owner can claim
  the name for 30 days. A URL people still visit can't be taken over at once
  by someone else.

## File system isolation

- Manifest paths are checked by the server (no absolute paths, `.`, `..`,
  backslashes, control characters or overlong names; `_ds/` is reserved), and
  storage-fs checks again that every resolved path stays inside the version
  folder before writing anything.
- The edge refuses request paths with dot segments, backslashes, NUL or invalid
  UTF-8 before touching the disk, never lists folders, and has no fallback to
  other files.
- Caddy mounts the sites volume read-only. The server runs as an unprivileged
  user.

## Response headers

Site responses carry `X-Content-Type-Options: nosniff` and a fixed
Content-Type table (unknown types are `application/octet-stream`, never
sniffed), `Referrer-Policy: strict-origin-when-cross-origin`, and HSTS when
served over HTTPS. The edge sets no cookies. API responses carry
`Cache-Control: no-store`.

## Limits

Per user: 20 sites, 20 claims and 60 deploys per hour. Per token: 600 API
calls per minute. Per deploy: 2,000 files, 10 MiB per file, 50 MiB in total,
a 4 MiB request body, and a one-hour window to finish. Operators can change
each one ([limits-and-errors.md](../spec/milestone-1/limits-and-errors.md)).

## Threat model for milestone 1

**In scope and handled:** token theft from the database or logs, deploying to
or deleting another user's site, path traversal through manifests or URLs,
reusing or tampering with upload URLs, half-deployed sites, name takeover
right after deletion, and casual resource exhaustion.

**Out of scope for milestone 1, by design:**

- **Every site is public.** Anyone who knows a URL can read its files.
  Private and signed-in sites arrive in milestone 2.
- **Users trust each other's content to some degree.** All sites share the
  apps domain, so they are separate origins (`a.apps.example.com` and
  `b.apps.example.com`) but the same site for cookies scoped to the parent
  domain. The edge sets no cookies, and nothing in milestone 1 relies on them.
  Milestone 2, which adds sign-in, will keep sessions off the apps domain.
- **The operator is trusted.** They hold the upload secret, the database and
  every file.
- **HTTPS is the operator's job.** The local setup uses plain HTTP on
  `*.localhost`, which never leaves the machine. Anything reachable from
  outside must be served over HTTPS with the operator's certificate.
- **No malware scanning or abuse reporting.** Admin tools for reports come
  after milestone 4.
- **One server process.** Deploy ordering relies on an in-process lock
  ([architecture.md](architecture.md#ordering-and-concurrency)); running
  several server replicas needs the database lock planned for milestone 3.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
