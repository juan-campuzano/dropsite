# Milestone 2 acceptance criteria

Each criterion is one test. Tests start their title with the criterion's ID.
API, edge and sign-in criteria run in the conformance suite against a live
deployment (the Docker setup in CI, with the `mail` profile). Criteria marked
**(browser)** run in Chromium with Playwright against the same deployment.
CLI criteria run the built CLI with `DROPSITE_CREDENTIAL_STORE=file` unless
they say otherwise. Adapter criteria run against the adapter directly.

The milestone 1 suite keeps running, with the changes listed in
[README.md](README.md#changes-to-milestone-1).

Unless a criterion says otherwise:

- "Ana" and "Ben" are publishers with verified emails (`ana@example.com`,
  `ben@example.com`), each with a password and an access token. "Cid" is a
  user who signed up through `/signup`, is not a publisher and has an
  unverified email.
- "a site" is a site owned by Ana with a live deploy holding `index.html`
  and `a.css`. Requests to it are made with Ana's credentials.
- "signs in to the site" means the full flow of
  [site-sign-in.md](site-sign-in.md) driven by an HTTP client that keeps
  cookies per host and follows redirects, including the consent step when it
  appears (answering Allow).
- "a site token" is the `token` from `/_ds/session` after signing in.
- Limits are the defaults from [limits-and-errors.md](limits-and-errors.md).
- Every API response is validated against `spec/openapi.yaml` as in
  milestone 1.

## Accounts (ACCT)

- **M2-ACCT-001** Given sign-up is open, when someone submits `/signup` with a
  new email, a name and a 10-character password, then they are signed in on
  the API host, and after they approve a device code, `GET /me` with the
  resulting token reports `emailVerified: false` and `canPublish: false`.
- **M2-ACCT-002** Given `DROPSITE_SIGNUP=closed`, then `GET /signup` answers
  `404`, `/login` shows no sign-up link, and posting a sign-up to the auth
  routes creates no user.
- **M2-ACCT-003** When signing in with Ana's email and a wrong password, and
  with an unknown email, then both attempts show the same message and status,
  and no session cookie is set.
- **M2-ACCT-004** Given 10 failed sign-ins for one email, or from one client
  IP, within 15 minutes, then the 11th attempt, even with the right password,
  answers `429`. Successful sign-ins do not count toward either limit.
- **M2-ACCT-005** Given a successful sign-in, then the session cookie is
  `HttpOnly`, `SameSite=Lax`, `Path=/`, has no `Domain` attribute, and is not
  sent with requests to any site origin.
- **M2-ACCT-006** Given Ana's platform session cookie and no token, when
  calling `GET /v1/me` with only the cookie, then the answer is
  `401 unauthenticated`.
- **M2-ACCT-007** Given email delivery is configured, when Cid signs up, then
  Mailpit receives one verification email; opening its link sets
  `emailVerified: true`; opening it again changes nothing and shows that the
  email is already verified.
- **M2-ACCT-008** Given email delivery is configured, when requesting a
  password reset for Ana and for an unknown email, then both pages answer the
  same way, Mailpit receives exactly one email (Ana's), its link sets a new
  password once, and the old password stops working.
- **M2-ACCT-009** Given the admin command `users create` without a password,
  then the new user is verified and a publisher; after
  `users set-password` (password on stdin) they can sign in.
- **M2-ACCT-010** Given Cid, when Cid claims a site with an account token,
  then the answer is `403 publishing_not_allowed`; after
  `users allow-publish --email <cid>`, the claim answers `201`.
- **M2-ACCT-011** Given `DROPSITE_PUBLISHERS=all`, then `GET /me` for Cid
  reports `canPublish: true` and Cid can claim a site.
- **M2-ACCT-012** Given a platform page form (`/logout`, `/device` approve,
  consent Allow) posted with an `Origin` other than the API origin, then the
  answer is `403` and nothing changes.
- **M2-ACCT-013** Given every platform page (`/login`, `/signup`,
  `/authorize`, `/device`), then it carries
  `Content-Security-Policy` with `frame-ancestors 'none'` and
  `X-Frame-Options: DENY`.
- **M2-ACCT-014** When requesting `/login?next=//evil.example/x` and
  `/login?next=https://evil.example/`, then after signing in the browser lands
  on the API host, not on `evil.example`.
- **M2-ACCT-015** (adapter) Given the `auth-better-auth` adapter configured
  with a fake GitHub provider, when it reports a verified email equal to an
  existing user's, then the sign-in links to that user; when it reports the
  same email as unverified, then no existing user is signed in.
- **M2-ACCT-016** (adapter) Given a user's password is set, then no column of
  any auth table contains the password.

## Device flow (DEVICE)

- **M2-DEVICE-001** When calling `POST /auth/device`, then the answer is
  `200` with a `deviceCode`, a `userCode` matching
  `^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$`,
  `verificationUri` = `<api-origin>/device`, `expiresIn` = 600 and
  `interval` = 5.
- **M2-DEVICE-002** Given a new code pair, when polling
  `POST /auth/device/token` once, then the answer is
  `400 authorization_pending`.
- **M2-DEVICE-003** Given a poll, when polling again 1 second later, then the
  answer is `400 slow_down`.
- **M2-DEVICE-004** Given Ana approves the user code on `/device` (typed in
  lowercase without the hyphen), when polling, then the answer is `200` with a
  token matching `^ds_cli_[A-Za-z0-9_-]{43}$` and Ana as `user`; `GET /me`
  with that token returns Ana; polling again answers
  `400 invalid_device_code`.
- **M2-DEVICE-005** Given Ana denies the user code, when polling, then the
  answer is `400 access_denied`, and no token was created.
- **M2-DEVICE-006** Given a code pair older than 10 minutes (clock moved in a
  unit test of the server core), when polling, then the answer is
  `400 expired_token`, and the user code is refused on `/device`.
- **M2-DEVICE-007** Given no platform session, when opening
  `verificationUriComplete`, then the browser is sent to `/login` and, after
  signing in, back to the approval page with the code filled in.
- **M2-DEVICE-008** Given 11 calls to `POST /auth/device` from one IP within
  an hour, then the 11th answers `429 rate_limited`.
- **M2-DEVICE-009** Given the approval page, then it shows the `clientName`
  sent when the flow started.

## Tokens (TOKEN)

- **M2-TOKEN-001** When Ana calls `POST /tokens` with `{"label": "ci"}`, then
  the answer is `201` with a `token` matching `^ds_pat_[A-Za-z0-9_-]{43}$`,
  the token works on `GET /me`, and `GET /tokens` lists it with kind `pat`
  and label `ci` but without the token.
- **M2-TOKEN-002** Given Ana's token X, when Ana calls `DELETE /tokens/{X}`,
  then the answer is `204` and the next request with X answers
  `401 unauthenticated`.
- **M2-TOKEN-003** When Ana calls `DELETE /tokens/current` with token Y, then
  the answer is `204` and Y stops working; Ana's other tokens keep working.
- **M2-TOKEN-004** When Ben calls `DELETE /tokens/{an id of Ana's}`, then the
  answer is `404 token_not_found` and Ana's token keeps working.
- **M2-TOKEN-005** Given Ana holds 50 unrevoked account tokens, when calling
  `POST /tokens`, then the answer is `403 token_limit_reached`.
- **M2-TOKEN-006** Given a CLI token whose `lastUsedAt` is 91 days ago (set in
  the registry), when using it, then the answer is `401 unauthenticated`.
- **M2-TOKEN-007** Given a site token, when calling `GET /sites`,
  `POST /sites`, `GET /tokens` and `POST /sites/{site}/deploys`, then each
  answer is `403 token_not_allowed`.
- **M2-TOKEN-008** Given a site token for site A, when calling a data
  operation on site B, then the answer is `404 site_not_found`.
- **M2-TOKEN-009** Given a site token with its last character changed, and
  one whose `exp` has passed, then both answer `401 unauthenticated` with the
  same body shape as milestone 1.
- **M2-TOKEN-010** Given Ana's site token for her site, when calling
  `GET /me`, then the answer is `200` with Ana.

## Visibility (VIS)

- **M2-VIS-001** When Ana claims a name without `visibility`, then the answer
  is `201` with `visibility: private`.
- **M2-VIS-002** When Ana claims names with `visibility` `signed-in` and
  `public`, then each answer is `201` with that visibility; with
  `"visibility": "secret"`, the answer is `400 invalid_request` and no site
  is created.
- **M2-VIS-003** Given Ana owns a private site, when she claims it again with
  `"visibility": "public"`, then the answer is `200` and the site is still
  private.
- **M2-VIS-004** When Ana sends `PATCH /sites/{site}` with each of the three
  values, then each answer is `200` with the new visibility, and
  `GET /sites/{site}` agrees.
- **M2-VIS-005** When Ben sends `PATCH /sites/{ana's site}`, then the answer
  is `404 site_not_found` and the visibility is unchanged.
- **M2-VIS-006** Given a public site that a visitor without a session loads,
  when Ana makes it private, then the visitor's next `GET /` answers `302` to
  `/_ds/login?return=%2F`.
- **M2-VIS-007** Given a private site, when Ana makes it public, then the next
  `GET /` without a session answers `200`.

## Invites (INVITE)

- **M2-INVITE-001** When Ana invites `Ben@Example.com `, then the answer is
  `201` with `email: ben@example.com`; inviting `ben@example.com` again
  answers `200`; `GET /sites/{site}/invites` lists it once.
- **M2-INVITE-002** When Ana invites each of `ben`, `@example.com`, `a@b`,
  `a@@b.com` and a 255-character address, then each answer is
  `400 invalid_email`.
- **M2-INVITE-003** When Ana removes an invited email, then the answer is
  `204`; removing it again answers `404 invite_not_found`.
- **M2-INVITE-004** When Ben lists, adds or removes invites of Ana's site,
  then each answer is `404 site_not_found`.
- **M2-INVITE-005** Given the site has 100 invites, when Ana adds another,
  then the answer is `403 invite_limit_reached` with `details.max` = 100.
- **M2-INVITE-006** Given Ana deletes a site with invites and claims the name
  again, then the new site's invite list is empty.

## Site sign-in (SIGNIN)

- **M2-SIGNIN-001** Given a private site, when requesting `/_ds/login?return=/a.css`,
  then the answer is `302` to `<api-origin>/authorize` with `site`,
  `redirect_uri` = `<site-origin>/_ds/callback`, `state`, `code_challenge`
  (43 base64url characters) and `code_challenge_method=S256`, and sets a
  `ds_auth` cookie that is `HttpOnly`, `SameSite=Lax`, `Path=/_ds/`, with
  `Max-Age` at most 600.
- **M2-SIGNIN-002** Given Ana has invited Ben to her private site, when Ben
  signs in to the site for the first time, then the consent screen names the
  site; after Allow, the browser lands on the `return` path with a `ds_site`
  cookie that is `HttpOnly`, `SameSite=Lax`, `Path=/`, host-only, and the
  page is served.
- **M2-SIGNIN-003** Given M2-SIGNIN-002 ran, when Ben signs in to the same site
  again (after clearing its cookies), then no consent screen appears.
- **M2-SIGNIN-004** When Ana signs in to her own site, then no consent screen
  appears.
- **M2-SIGNIN-005** Given Ben is not invited, when Ben signs in to Ana's
  private site, then `/authorize` shows the no-access page, does not redirect
  to the site, and no `ds_site` cookie is ever set for the site origin.
- **M2-SIGNIN-006** Given Ana invited Cid's email but it is unverified, when
  Cid signs in to the site, then the no-access page appears with the hint to
  verify the email; after `users verify-email` for Cid, the sign-in succeeds.
- **M2-SIGNIN-007** Given a signed-in site, when Cid signs in, then after
  consent Cid's browser is served the page.
- **M2-SIGNIN-008** When requesting `/authorize` with a `redirect_uri` of
  another site, of `https://evil.example/_ds/callback`, or with
  `code_challenge_method=plain`, then the page shows an error and the answer
  is not a redirect.
- **M2-SIGNIN-009** Given a consent screen, when Ben chooses Cancel, then the
  browser reaches `/_ds/callback?error=access_denied`, which sets no
  `ds_site` cookie, and the next sign-in asks for consent again.
- **M2-SIGNIN-010** Given a callback URL with a valid `code` but a `state`
  that differs from the `ds_auth` cookie, then the answer is `400` and no
  `ds_site` cookie is set.
- **M2-SIGNIN-011** Given a valid callback URL, when it is requested a second
  time (same cookies), then the second answer is `400` and sets no cookie.
- **M2-SIGNIN-012** Given an authorization code, when redeemed from another
  browser that started its own flow (its own `ds_auth` cookie and verifier),
  then it is refused.
- **M2-SIGNIN-013** (server core) Given an authorization code 61 seconds old,
  then redeeming it fails.
- **M2-SIGNIN-014** Given each of `return=//evil.example/`,
  `return=https://evil.example/`, `return=/\evil.example` and
  `return=%0d%0aSet-Cookie:x=1`, when completing the sign-in, then the final
  redirect is to `/` on the site origin and no extra header is set.
- **M2-SIGNIN-015** Given a platform session for Ana, when she opens her
  site's `/_ds/login`, then the browser reaches the site's page without
  showing any page on the API host.
- **M2-SIGNIN-016** Given Ana signs out of the API host (`POST /logout`), then
  her existing `ds_site` cookie still opens the site until its edge window
  ends, and the next sign-in to the site asks her to sign in on the API host.

## Site sessions and tokens (SESSION)

- **M2-SESSION-001** Given no site session, when requesting `/_ds/session` on
  a private site, then the answer is `200` with `user`, `token` and
  `expiresAt` null, `site`, `apiUrl`, `visibility` and `limits` set, and
  `Cache-Control: no-store`.
- **M2-SESSION-002** Given Ben signed in to a site, when requesting
  `/_ds/session`, then `user` is Ben (with `id`, `name`, `email`, `image`),
  `token` starts with `ds_site_`, and `expiresAt` is 15 minutes away (±10
  seconds).
- **M2-SESSION-003** Given Ben's site session cookie for site A, when sent to
  site B's `/_ds/session` (cookie copied by the test), then `user` is null.
- **M2-SESSION-004** Given Ben signed in to Ana's private site, when Ana
  removes Ben's invite, then Ben's next `/_ds/session` reports `user` null and
  clears the cookie, and an API call with Ben's earlier site token answers
  `403 site_access_denied`.
- **M2-SESSION-005** Given `DROPSITE_EDGE_SESSION_SECONDS=5`, Ben signed in to
  a private site and his invite removed directly in the registry with no
  further API call, then a page request more than 5 seconds after sign-in
  answers `302` to `/_ds/login`.
- **M2-SESSION-006** Given a site session cookie older than 10 minutes (signed
  by the test with the test secret), when requesting `/_ds/session`, then the
  response sets a new `ds_site` cookie with a recent `iat`.
- **M2-SESSION-007** Given a site session cookie with `iat` 8 days ago, then
  `/_ds/session` reports `user` null.
- **M2-SESSION-008** When posting `/_ds/logout` with
  `Origin: <site origin>`, then the answer is `204` and clears `ds_site`;
  without `Origin`, or with another site's origin, the answer is
  `403 forbidden_origin` and the cookie stays.
- **M2-SESSION-009** Given Ben withdraws his consent with
  `DELETE /consents/{site}`, then his site token answers
  `403 site_access_denied` and his next sign-in to the site asks for consent;
  `GET /consents` no longer lists the site.
- **M2-SESSION-010** Given Ana deletes a site Ben signed in to and claims the
  name again, then Ben's old site session and site token do not work on the
  new site.
- **M2-SESSION-011** Given a site session cookie, then no `/_ds/` response
  and no API response contains the platform session cookie or any account
  token.

## CORS (CORS)

- **M2-CORS-001** Given a preflight to `/v1/sites/{site}/collections/x/documents`
  with `Origin: <site origin>`, `Access-Control-Request-Method: POST` and
  `Access-Control-Request-Headers: authorization, content-type`, then the
  answer is `204` with `Access-Control-Allow-Origin: <site origin>`, the
  allowed methods and headers, and `Access-Control-Max-Age: 600`, and no
  `Access-Control-Allow-Credentials`.
- **M2-CORS-002** Given the same preflight with another site's origin, then
  the answer is `403 origin_not_allowed` without CORS headers.
- **M2-CORS-003** Given a data request with `Origin: <site origin>` that
  fails (`401`), then the error response carries
  `Access-Control-Allow-Origin: <site origin>`.
- **M2-CORS-004** Given `GET /v1/sites` with `Origin: <site origin>`, then the
  response carries no CORS headers.
- **M2-CORS-005** Given a file upload URL, when preflighted with the bound
  site's origin, then it allows `PUT` and `Content-Type`; given a deploy
  upload URL, the preflight gets no CORS headers.

## Edge (EDGE)

- **M2-EDGE-001** Given a private site and no session, when requesting `/`,
  `/a.css`, `/missing.txt` and `/docs?x=1` with `GET` and `HEAD`, then each
  answer is `302` to `/_ds/login?return=<percent-encoded path and query>` with
  `Cache-Control: no-store`.
- **M2-EDGE-002** Given a signed-in site and no session, when requesting `/`,
  then the answer is `302` to `/_ds/login?return=%2F`.
- **M2-EDGE-003** Given a private site and no session, when sending `POST /`,
  then the answer is `405` with `Allow: GET, HEAD`.
- **M2-EDGE-004** Given Ben signed in to a private site, then `/` is served
  with `Cache-Control: private, no-cache`, `/a.css` with
  `Cache-Control: private, max-age=60`, and neither response has
  `Set-Cookie`.
- **M2-EDGE-005** Given Ben signed in to site A, when his `ds_site` cookie is
  sent to private site B's `/`, then the answer is `302` to `/_ds/login`.
- **M2-EDGE-006** Given a private site with no live deploy, when its owner
  signs in, then `/` answers the platform 404.
- **M2-EDGE-007** Given a private site and the server stopped, when
  requesting `/` with a valid session and without one, then both answers are
  `503` with `Cache-Control: no-store` and contain no file of the site; a
  public site is still served.
- **M2-EDGE-008** When requesting `/_ds/sdk.js` on a private site without a
  session, then the answer is `200` with
  `Content-Type: text/javascript; charset=utf-8`.
- **M2-EDGE-009** When sending `POST /_ds/session` and `GET /_ds/logout`, then
  each answer is `405` with the route's `Allow` header.
- **M2-EDGE-010** When requesting `/_ds/login` on an unclaimed name and on a
  reserved name, then each answer is the platform 404.
- **M2-EDGE-011** Given a site session cookie with a forged signature, when
  requesting a private site's `/`, then the answer is `302` to `/_ds/login`.

## Documents (DB)

In this section "Ben" is invited to Ana's private site and has signed in to
it; calls use his site token unless stated.

- **M2-DB-001** When Ben creates `{"data": {"choice": "a"}}` in `votes`, then
  the answer is `201` with an `id`, `collection: votes`, the data,
  `visibility: site`, Ben's id as `ownerId`, and `createdAt` = `updatedAt`.
- **M2-DB-002** Given M2-DB-001, when Ana (site token) gets and lists `votes`,
  then she sees Ben's document.
- **M2-DB-003** Given Ben creates a document with `"visibility": "owner"`,
  then Ana (the site owner) can read it, another invited user Dee gets
  `404 document_not_found` on `GET` and does not see it in lists.
- **M2-DB-004** Given Ben's document, when Dee updates and deletes it, then
  each answer is `403 not_document_owner` and the document is unchanged.
- **M2-DB-005** Given Ben's document, when Ana (site owner) deletes it, then
  the answer is `204` and `GET` answers `404 document_not_found`.
- **M2-DB-006** Given `{"a": 1, "b": {"c": 2, "d": 3}}`, when Ben patches it
  with `{"data": {"a": null, "b": {"c": 5}, "e": [1]}}`, then the result is
  `{"b": {"c": 5, "d": 3}, "e": [1]}` and `updatedAt` > `createdAt`.
- **M2-DB-007** Given 20 concurrent patches by Ben, each setting a different
  key on the same document, then the document ends with all 20 keys.
- **M2-DB-008** When creating with `data` equal to `[]`, `"x"`, `1`, `null`
  and an object nested 33 levels deep, then each answer is
  `400 invalid_document`; a patch that is not an object answers
  `400 invalid_document`; a patch with `visibility` answers
  `400 invalid_request`.
- **M2-DB-009** When creating a document whose serialized `data` is 262,145
  bytes, then the answer is `413 document_too_large` with `details.max` =
  262144; at 262,144 bytes the answer is `201`.
- **M2-DB-010** When using collection names `Votes`, `1st`, `_x`, `a.b`, and a
  64-character name, then each answer is `400 invalid_collection_name`;
  `a`, `my_votes-2` and a 63-character name are accepted.
- **M2-DB-011** Given `DROPSITE_MAX_DOCUMENTS_PER_SITE=5` and 5 documents,
  when creating a sixth, then the answer is `403 document_limit_reached`;
  after deleting one, creating answers `201`.
- **M2-DB-012** Given `DROPSITE_MAX_COLLECTIONS_PER_SITE=2` and documents in
  2 collections, when creating in a third, then the answer is
  `403 collection_limit_reached`; creating in one of the two works.
- **M2-DB-013** Given `DROPSITE_RATE_WRITES_PER_MINUTE=5`, when Ben makes 6
  writes in a minute, then the sixth answers `429 rate_limited` with
  `Retry-After`; Ana's writes on the same site are not affected.
- **M2-DB-014** Given 120 documents, when listing with `limit=50` and
  following `nextCursor`, then three pages return all 120 once, newest first;
  with `order=asc` oldest first; the last page has no `nextCursor`.
- **M2-DB-015** Given documents by Ana and Ben, when Ben lists with
  `owner=me`, then only his are returned; anonymously on a public site,
  `owner=me` answers `401 unauthenticated`.
- **M2-DB-016** Given a public site, when listing and getting `site`
  documents with no `Authorization` header, then the answers are `200`;
  creating, patching and deleting without a token answer
  `401 unauthenticated`; `owner` documents are not returned.
- **M2-DB-017** Given a private site, when listing without a token, then the
  answer is `401 unauthenticated`.
- **M2-DB-018** Given a signed-in site, when Cid (signed in to it) creates a
  document, then the answer is `201`.
- **M2-DB-019** Given Ana's account token, when she creates and lists
  documents of her own site, then it works as the site owner; Ben's account
  token on Ana's site answers `403 token_not_allowed`.
- **M2-DB-020** Given a site with documents, when Ana deletes the site, then
  listing with her account token answers `404 site_not_found`; after she
  claims the name again, every collection is empty.
- **M2-DB-021** Given documents in two collections, when Ana calls
  `GET /sites/{site}/collections`, then both are listed with their counts;
  Ben's site token gets `403 token_not_allowed`.
- **M2-DB-022** When requesting a document id that does not exist, and with a
  malformed `cursor`, then the answers are `404 document_not_found` and
  `400 invalid_request`.

## Isolation (ISO)

- **M2-ISO-001** Given sites A (Ana) and B (Ben) with a collection `notes` in
  each, when a site token for A lists `notes` on A, then only A's documents
  are returned, and using a document id from B on A answers
  `404 document_not_found`.
- **M2-ISO-002** (adapter, `db-postgres`) Given every data table, then
  row-level security is enabled and forced on it (checked in `pg_class`), and
  the `dropsite_data` role does not have `BYPASSRLS`.
- **M2-ISO-003** (adapter, `db-postgres`) Given rows of sites A and B in every
  data table, when a query without any `WHERE` clause runs as
  `dropsite_data` with `dropsite.site_id` set to A, then it returns only A's
  rows; with `dropsite.site_id` unset it returns no rows.
- **M2-ISO-004** (adapter, `db-postgres`) Given an `owner` document of Ben on
  site A, when a query runs as `dropsite_data` for site A with
  `dropsite.user_id` = Dee and `dropsite.site_owner` = false, then the row is
  not returned; with `dropsite.user_id` = Ben, or `dropsite.site_owner` =
  true, it is.
- **M2-ISO-005** (adapter, `db-postgres`) Given an insert or update as
  `dropsite_data` for site A that sets `site_id` to B, then it fails.
- **M2-ISO-006** Given a request body with an extra `siteId`, `site_id`,
  `ownerId` or `owner_id` field, then it is ignored: the document belongs to
  the path's site and the token's user.
- **M2-ISO-007** Given files uploaded to sites A and B, when a site token for
  A gets B's file id on A, then the answer is `404 file_not_found`, and
  `<A's origin>/_ds/files/<B's id>/<name>` is the platform 404.

## Files (FILES)

- **M2-FILES-001** When Ben creates a file `cat.png` (`image/png`, with its
  size and SHA-256), uploads it to the returned URL with the returned headers
  and completes it, then the answers are `201`, `204` and `200`, and the file
  is `ready` with
  `url` = `<site-origin>/_ds/files/<id>/cat.png`.
- **M2-FILES-002** Given a pending file, when completing it before uploading,
  then the answer is `409 file_incomplete`; completing a ready file again
  answers `200`.
- **M2-FILES-003** Given a file upload URL, when uploading bytes whose SHA-256
  differs, then the answer is `422 hash_mismatch` and completing answers
  `409 file_incomplete`; uploading one extra byte answers
  `422 size_mismatch`.
- **M2-FILES-004** When creating a file of 10,485,761 bytes, then the answer is
  `413 file_too_large` with `details.limit` = `maxUploadBytes`.
- **M2-FILES-005** Given `DROPSITE_MAX_SITE_UPLOAD_BYTES=1000` and a pending
  600-byte file, when creating another 600-byte file, then the answer is
  `403 upload_quota_exceeded`; given `DROPSITE_MAX_FILES_PER_SITE=1` and one
  file, creating another answers `403 upload_quota_exceeded` with
  `details.limit` = `maxFilesPerSite`.
- **M2-FILES-006** When creating files named `a/b.png`, `..`, `a\b`, a name
  with a control character and a 256-byte name, then each answer is
  `400 invalid_file_name`.
- **M2-FILES-007** Given ready files with types `image/png`,
  `application/pdf`, `text/plain`, `text/html` and `image/svg+xml`, when
  requesting their URLs with a session, then the first three are served with
  their type and `Content-Disposition: inline`, the last two as
  `application/octet-stream` with `Content-Disposition: attachment`, and all
  five carry `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: default-src 'none'; sandbox`.
- **M2-FILES-008** Given a ready file on a private site, when requesting its
  URL without a session, then the answer is `302` to `/_ds/login`; on a public
  site the answer is `200` with `Cache-Control: public, max-age=300`.
- **M2-FILES-009** Given a ready file, when requesting its URL with a wrong
  name, and a pending file's URL, then each answer is the platform 404.
- **M2-FILES-010** Given Ben's file, when Dee deletes it, then the answer is
  `403 not_file_owner`; when Ana (site owner) deletes it, `204`, then its URL
  answers the platform 404 and `GET` answers `404 file_not_found`.
- **M2-FILES-011** (server core) Given a pending file older than 1 hour, then
  it is removed with its staged bytes and no longer counts toward the quota.
- **M2-FILES-012** Given files by Ana and Ben, when listing with `owner=me`,
  then only the caller's ready files are returned, newest first.
- **M2-FILES-013** Given a site with files, when Ana deploys a new version,
  then every file is still served; when Ana deletes the site, then the files
  are gone from the sites volume.
- **M2-FILES-014** Given a ready file, when requesting it with
  `If-None-Match: <its ETag>`, then the answer is `304`.

## SDK (SDK)

These run in Chromium on pages deployed to the sites.

- **M2-SDK-001** (browser) Given a public site loading `/_ds/sdk.js`, when a
  visitor who is not signed in calls `dropsite.auth.user()`, then it resolves
  to `null`.
- **M2-SDK-002** (browser) Given Ben signed in to Ana's private site, when the
  page calls `dropsite.auth.user()`, then it resolves to Ben's `id`, `name`,
  `email` and `image`.
- **M2-SDK-003** (browser) When `dropsite.auth.signIn()` runs on a public
  site's `/page.html?x=1`, then the browser goes through sign-in and returns
  to `/page.html?x=1` with `auth.user()` set.
- **M2-SDK-004** (browser) Given a signed-in visitor, when `auth.signOut()`
  resolves, then `auth.user()` resolves to `null` and the edge no longer
  serves the private site without a new sign-in.
- **M2-SDK-005** (browser) When a page creates, gets, lists, updates and
  deletes a document with `db.collection("notes")`, then each call resolves as
  in [sdk.md](sdk.md) and `get` after `delete` resolves to `null`.
- **M2-SDK-006** (browser) When `db.collection("Bad Name")` is called, then it
  throws a `DropsiteError` with code `invalid_collection_name` and no request
  is made.
- **M2-SDK-007** (browser) Given an anonymous visitor on a public site, when
  the page calls `create`, then it rejects with code `unauthenticated` and
  status `401`.
- **M2-SDK-008** (browser) Given the server answers `413 document_too_large`,
  then the rejection has `code`, `status`, `message`, `details` and
  `requestId` from the response.
- **M2-SDK-009** (browser) Given `DROPSITE_SITE_TOKEN_SECONDS=20`, when a page
  makes a call, waits 30 seconds and calls again, then both succeed and the
  second used a newer token.
- **M2-SDK-010** (browser) When a page calls `files.upload(file)` with a
  200 KB PNG, then it resolves to a ready file whose `url` serves the same
  bytes; with a file over `limits.maxUploadBytes`, it rejects with
  `file_too_large` without calling the API.
- **M2-SDK-011** (browser) Given the API answers `503` once for a `list`,
  then the call succeeds after a retry; given it answers `503` once for a
  `create`, then the call rejects and only one create reached the server.
- **M2-SDK-012** The `@dropsite/sdk` package's type declarations compile in a
  strict TypeScript project that uses every member listed in
  [sdk.md](sdk.md), including `db.collection<T>()`.

## CLI (CLI)

- **M2-CLI-001** Given a terminal-less run of `dropsite login --no-browser`,
  then stderr shows the verification URL and the user code, stdout is empty;
  after the test approves the code as Ana, the exit code is 0 and
  `dropsite whoami` prints Ana's name and email.
- **M2-CLI-002** Given `dropsite login` and the test denies the code, then the
  exit code is 1, the `--json` error code is `login_denied`, and nothing is
  stored.
- **M2-CLI-003** Given `dropsite login` and the code expires (server core
  clock in a test build), then the exit code is 1 and the error code is
  `login_expired`.
- **M2-CLI-004** Given the server answers `slow_down` once, then the CLI's
  following polls are at least 10 seconds apart and the login still succeeds.
- **M2-CLI-005** Given `DROPSITE_CREDENTIAL_STORE=keychain` on a machine with
  a keychain (CI on macOS), when logging in, then the token is in the
  keychain under service `dropsite` and the config file contains no token.
- **M2-CLI-006** Given `DROPSITE_CREDENTIAL_STORE=auto` and no keychain, when
  logging in, then the token is in the config file with mode `0600` and
  stderr warns once.
- **M2-CLI-007** Given a logged-in CLI, when running `dropsite logout`, then
  the token is revoked on the server (`GET /me` with it answers `401`) and
  removed locally; with the API unreachable, the exit code is still 0 and
  stderr warns.
- **M2-CLI-008** Given a login of any kind, then no output of `login`,
  `logout` or `whoami` contains the token.
- **M2-CLI-009** When running `dropsite deploy <folder> --site new-cli-site`,
  then the site is claimed private and stderr says it is private; with
  `--public` for another new site, the site is public and served.
- **M2-CLI-010** Given an existing private site, when deploying with
  `--public`, then the site stays private and stderr names
  `dropsite visibility`.
- **M2-CLI-011** When running `dropsite visibility` and
  `dropsite visibility public` for a site, then the first prints `private` and
  the second sets and prints `public`.
- **M2-CLI-012** When running `dropsite invite ben@example.com
dee@example.com`, `dropsite invites` and `dropsite uninvite dee@example.com`,
  then the invite list ends with only `ben@example.com`; `dropsite invite
not-an-email` exits 2 without a request.
- **M2-CLI-013** When running `dropsite token create --label ci`, then stdout
  is the token and a newline, the token works, `dropsite token list` shows it
  without the token, and `dropsite token revoke <id>` makes it fail.
- **M2-CLI-014** Given an empty folder, when running `dropsite init my-agents`,
  then `AGENTS.md` and the four `SKILL.md` files exist, each `SKILL.md` has
  front matter with `name` and `description`, `index.html` loads
  `/_ds/sdk.js`, and `--json` lists all of them in `created`.
- **M2-CLI-015** Given a folder with an existing `AGENTS.md` and
  `.claude/skills/dropsite-db/SKILL.md`, when running `dropsite init x --force`,
  then both files are unchanged and stderr reports them as kept; with
  `--no-agents` in an empty folder, neither `AGENTS.md` nor `.claude/` is
  created.
- **M2-CLI-016** Given a folder with `AGENTS.md` and `CLAUDE.md` at its root
  and `docs/AGENTS.md`, when deploying it, then the root files are not in the
  manifest and `docs/AGENTS.md` is.
- **M2-CLI-017** When running `dropsite ls`, then the table has the columns
  `NAME`, `VISIBILITY`, `URL` and `DEPLOYED`.
- **M2-CLI-018** Given a milestone 1 config file with a token and
  `DROPSITE_CREDENTIAL_STORE=file`, when running `dropsite ls`, then it works
  with that token.

## Storage adapter (FS)

- **M2-FS-001** Given `setVisibility(site, "public")` then
  `setVisibility(site, "private")`, then the `public` marker exists after the
  first call and not after the second, and each change is a single rename or
  unlink.
- **M2-FS-002** Given a user file is accepted, then it lives outside
  `versions/` and `activate` of a new deploy leaves it in place.
- **M2-FS-003** Given a file upload token for site A, when presented to the
  adapter with site B's pending check, then it is refused and nothing is
  written under B.
- **M2-FS-004** Given `removeSite`, then the site's files, staged files and
  marker are gone.

## Docker deployment (DOCKER)

- **M2-DOCKER-001** Given `DROPSITE_AUTH_SECRET` unset, shorter than 32 bytes,
  or equal to `DROPSITE_UPLOAD_SECRET`, when the server starts, then it exits
  non-zero with a message naming `DROPSITE_AUTH_SECRET`.
- **M2-DOCKER-002** Given `DROPSITE_GITHUB_CLIENT_ID` without its secret, or
  `DROPSITE_SMTP_URL` without `DROPSITE_MAIL_FROM`, when the server starts,
  then it exits non-zero naming the missing setting.
- **M2-DOCKER-003** Given a milestone 1 database and sites volume (made by the
  milestone 1 image with two users, tokens, and a deployed site), when the
  milestone 2 image starts on them, then the users keep their ids and are
  verified publishers, their tokens work, the site is still public and served
  without a session, and its `public` marker exists.
- **M2-DOCKER-004** Given the internal edge-check port, then it is not
  published on the host (checked with `docker compose port`), and requests to
  the API host never reach the edge-check endpoint.
- **M2-DOCKER-005** Given `docker compose down` and `up` with volumes kept,
  then users, platform sessions, site sessions, documents and files still
  work.
- **M2-DOCKER-006** Given Postgres is stopped, then a public site is still
  served and a private site answers `503`.

## Example (EXAMPLE)

- **M2-EXAMPLE-001** (browser) Given `examples/voting` deployed by Ana as a
  private site with Ben invited, when Ben opens it, signs in, consents and
  votes, then his vote is stored with his `ownerId`; when he votes again, the
  page updates his vote instead of adding one; Ana sees the totals; Cid, not
  invited, gets the no-access page.
