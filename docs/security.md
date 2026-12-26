# Security (milestones 1 and 2)

What dropsite protects, how, and what it leaves for later milestones. Read
this before you run dropsite for other people. Milestone 2 added accounts,
private sites, site sign-in, documents and user files; their sections follow
the milestone 1 ones.

## What is protected

| Asset                            | Threat                                                              |
| -------------------------------- | ------------------------------------------------------------------- |
| Access tokens                    | Theft from the database, logs or the CLI's config file              |
| A user's sites                   | Someone else deploying to, reading the history of, or deleting them |
| Visitors of a deleted site's URL | Someone else taking the name and serving different content          |
| The server's file system         | Paths in manifests or URLs that reach outside a site's folder       |
| Service availability             | One user exhausting storage, requests or names                      |
| Accounts and sessions            | Password guessing, session theft, cross-site form posts             |
| Private sites                    | Pages, data or files read by someone who is not a member            |
| One site's data                  | Another site's pages or tokens reading or changing it               |
| Visitors of a site               | An uploaded file running script on the site's origin                |

## Tokens

- Personal access tokens are `ds_pat_` plus 32 random bytes. The prefix lets
  secret scanners find leaked tokens.
- The registry stores only the SHA-256 of each token. A test scans every
  column of every table for the token itself.
- Users create and revoke their own personal tokens (`POST /tokens`,
  `dropsite token create`); the CLI gets its own token through the device
  flow, where the person approves a code on the API host. At most 50 account
  tokens per user; CLI tokens stop working after 90 days unused. A revoked
  token fails on the next request.
- Missing, malformed, unknown and revoked tokens all get the same `401`, so
  the answer doesn't tell an attacker which case they hit. A malformed token is
  rejected before any database lookup.
- The server never logs tokens, upload tokens or `Authorization` headers. The
  upload token is removed from logged paths.
- The CLI keeps its token in the OS keychain, passing it to the keychain tool
  on stdin, never in arguments. Without a keychain it uses a file with mode
  `0600` and says so. It never prints a token except `token create`, once.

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

## Accounts and sessions

- Passwords are hashed by Better Auth; a test checks that no column of any
  auth table holds the password. Failed sign-ins are limited to 10 per 15
  minutes per email and per client address (successful ones do not count),
  and a wrong password and an unknown email get the same answer.
- The platform session cookie is `HttpOnly`, `SameSite=Lax`, host-only on the
  API host (`__Host-` over HTTPS), so no site origin ever receives it. It does
  not authenticate `/v1`: the API takes only bearer tokens.
- Platform pages refuse form posts whose `Origin` is not the API origin, carry
  `frame-ancestors 'none'` and `X-Frame-Options: DENY`, and only follow
  same-host `next` values.
- New accounts are unverified and may not publish until the operator allows
  it (`DROPSITE_PUBLISHERS=approved`, the default). OAuth sign-in links to an
  existing user only when the provider reports the email as verified.

## Site sign-in and site tokens

- A site signs a visitor in with an authorization-code flow and PKCE (S256)
  between the site origin and the API host. The flow cookie is encrypted, the
  code lives 60 seconds and works once, and `return` paths that could leave
  the site end at `/`.
- The site session cookie `ds_site` is `HttpOnly`, `SameSite=Lax` and
  host-only on that site's origin, signed with a key derived from
  `DROPSITE_AUTH_SECRET` for that site's incarnation: it means nothing on
  another site, or on a site claimed again under the same name.
- Pages get a short-lived site token (15 minutes) from `/_ds/session`. It may
  only call `GET /me` and that site's data and files routes; access is checked
  again on every call, so removing an invite or withdrawing consent ends it
  at once.
- A visitor allows a site once to know their name, email and picture and to
  save data as them; they can withdraw that (`DELETE /consents/{site}`).

## Private sites at the edge

A site is `private` (owner and invited, verified emails), `signed-in` or
`public`. Public sites are served from disk while their `public` marker
exists. For any other site, Caddy asks the server's edge-check endpoint, on a
port that is never published, before serving a file; a missing or invalid
session gets a redirect to sign-in with `Cache-Control: no-store`, and if the
server is down a private site answers `503` rather than serving anything.
Member pages are sent with `Cache-Control: private`.

## Data isolation

Every documents and files query runs as the `dropsite_data` Postgres role
with row-level security enabled and forced on each data table: the site, the
user and whether the user owns the site are set per transaction, so even a
query that forgot its `WHERE site_id = ...` sees only the current site's rows,
and `owner` documents only for their author and the site owner. Account
tokens reach only their owner's sites; another site's data is reached through
that site, with consent.

## User files

Uploads are bound to one site, file, hash and size by a signed URL. Files are
served from the site's origin under `/_ds/files/` with
`Content-Security-Policy: default-src 'none'; sandbox` and `nosniff`; only
images, audio, video, PDF and plain text display inline, and everything else
(HTML and SVG included) downloads, so an upload cannot run script where it
could read a visitor's site token.

## CORS

Only a site's own origin may call that site's data and files routes from a
browser, without credentials (tokens travel in `Authorization`). Every other
API route sends no CORS headers.

## Threat model for milestone 1

**In scope and handled:** token theft from the database or logs, deploying to
or deleting another user's site, path traversal through manifests or URLs,
reusing or tampering with upload URLs, half-deployed sites, name takeover
right after deletion, and casual resource exhaustion.

**Out of scope for milestone 1, by design:**

- **Every site is public.** Anyone who knows a URL can read its files.
  Milestone 2 added private and signed-in sites.
- **Users trust each other's content to some degree.** All sites share the
  apps domain, so they are separate origins (`a.apps.example.com` and
  `b.apps.example.com`) but the same site for cookies scoped to the parent
  domain. Milestone 2 keeps every session cookie host-only, so no site can
  read or set another's.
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

## Threat model for milestone 2

**In scope and handled:** reading a private site's pages, data or files
without being a member; one site's pages or tokens reaching another site's
data; session or code replay in the sign-in flow; open redirects through
`next` and `return`; cross-site form posts to platform pages; framing of
platform pages; uploaded files running script; password guessing at a modest
rate.

**Out of scope for milestone 2, by design:**

- **A site's own pages are trusted with its visitors' site tokens.** Any
  script a site's owner deploys can act as a signed-in visitor on that site's
  data. Visitors consent per site for this reason.
- **Client-side rules only.** Collections have no server-side schema or
  per-field rules beyond `site` and `owner` visibility; a page that limits
  people to one vote, for example, cannot stop someone calling the API
  directly.
- **One network address can mean many people.** The sign-in and device-flow
  limits are per client address, so people behind one address share them.
- **No two-factor sign-in, passkeys or account lockout notifications.**

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
