# Site sign-in, site sessions and site tokens

A site never sees the platform session. Instead, each site origin gets its own
**site session** (an HttpOnly cookie for that one host), and the SDK trades it
for short-lived **site tokens** to call the API. This is the per-site
equivalent of an identity-aware proxy.

## Platform routes on a site

The path prefix `/_ds/` on every site origin is reserved (milestone 1). The
edge passes these routes to the server, with the site's `Host`; every other
`/_ds/` path is the platform 404.

| Route                        | Method    | Purpose                                               |
| ---------------------------- | --------- | ----------------------------------------------------- |
| `/_ds/login`                 | GET       | Starts the sign-in flow.                              |
| `/_ds/callback`              | GET       | Ends it: sets the site session.                       |
| `/_ds/session`               | GET       | The current user and a fresh site token, for the SDK. |
| `/_ds/logout`                | POST      | Clears the site session.                              |
| `/_ds/sdk.js`                | GET, HEAD | The browser SDK (see [sdk.md](sdk.md)).               |
| `/_ds/files/{fileId}/{name}` | GET, HEAD | User files (see [files.md](files.md)).                |

These routes work for every visibility, including on a public site (so its
visitors can sign in to write data). They do not depend on the site having a
live deploy. Responses from `/_ds/login`, `/_ds/callback`, `/_ds/session` and
`/_ds/logout` carry `Cache-Control: no-store`. On an unclaimed, reserved or
invalid name, every `/_ds/` route is the platform 404.

## Sign-in flow

```
Browser              Site origin (/_ds/*)          API host
   │  GET /notes/ (private, no session)
   │ ─────────────────────► edge: 302 /_ds/login?return=/notes/
   │  GET /_ds/login?return=/notes/
   │ ─────────────────────► server: set ds_auth cookie (state, verifier, return)
   │                         302 <api>/authorize?site=...&code_challenge=...&state=...
   │  GET /authorize ─────────────────────────────────────► sign in if needed,
   │                                                         access check, consent
   │  ◄──────────────────────────────────────────────────── 302 <site>/_ds/callback?code=...&state=...
   │  GET /_ds/callback ───► server: check state, redeem code with verifier,
   │                         set ds_site cookie, clear ds_auth, 302 /notes/
```

### 1. `GET /_ds/login?return=<path>`

1. `return` is used only if it is a path on the site: it starts with `/`, does
   not start with `//`, and has no backslash or control character. Otherwise
   it is `/`.
2. The server creates a `state` (16 random bytes) and a PKCE `code_verifier`
   (32 random bytes, base64url), and stores them with `return` in a cookie
   `ds_auth` on the site origin: `HttpOnly`, `SameSite=Lax`, `Path=/_ds/`,
   `Max-Age=600`, `Secure` over HTTPS, and its value encrypted and
   authenticated with a key derived from `DROPSITE_AUTH_SECRET`.
3. It answers `302` to
   `<api-origin>/authorize?site=<name>&redirect_uri=<site-origin>/_ds/callback&state=<state>&code_challenge=<S256(verifier)>&code_challenge_method=S256`.

### 2. `GET /authorize` on the API host

1. Without a platform session: `302 /login?next=<this URL>`.
2. `redirect_uri` MUST equal `<site-origin of site>/_ds/callback` exactly, and
   `code_challenge_method` MUST be `S256`. Otherwise the page shows an error
   and does **not** redirect anywhere (no open redirect).
3. The access check runs (see
   [visibility-and-access.md](visibility-and-access.md#access-check)), without
   the consent step. No access: the "no access" page, no redirect.
4. If consent is needed, the consent screen. Cancel redirects to
   `redirect_uri?error=access_denied&state=<state>`.
5. Otherwise, the server stores a one-time **authorization code** (32 random
   bytes, stored as a hash) bound to the user, the site incarnation, the
   `code_challenge` and the `redirect_uri`, valid for 60 seconds, and answers
   `302 redirect_uri?code=<code>&state=<state>`.

### 3. `GET /_ds/callback?code=...&state=...`

1. Without a valid `ds_auth` cookie, or if `state` differs from the cookie's:
   `400` page "This sign-in link has expired. Try again." with a link to
   `/_ds/login`, and no session.
2. With `error=access_denied`: the cancelled page (see
   [Consent](visibility-and-access.md#consent)), `ds_auth` cleared.
3. The server redeems the code with the cookie's `code_verifier`. The code must
   exist, be unused, be unexpired, belong to this site's current incarnation,
   and `S256(code_verifier)` must equal its `code_challenge`. A code is
   redeemed at most once, even by concurrent requests. Any failure: the
   expired-link page.
4. Success: set the site session cookie (below), clear `ds_auth`, and answer
   `302` to the stored `return` path.

Because the code is bound to a challenge only the browser that started the
flow can answer, a code that leaks through logs or the `Referer` header is
useless on its own.

## Site session cookie

| Attribute | Value                                                                        |
| --------- | ---------------------------------------------------------------------------- |
| Name      | `ds_site`; `__Host-ds_site` over HTTPS                                       |
| Value     | `v1.<payload>.<signature>`: base64url JSON payload and HMAC-SHA256 signature |
| Payload   | `site` (name), `sid` (site incarnation id), `sub` (user id), `iat` (seconds) |
| Flags     | `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`, `Secure` over HTTPS       |
| `Max-Age` | 7 days (`DROPSITE_SITE_SESSION_DAYS`)                                        |

The cookie is accepted in two places, with two windows:

- **The edge** (to serve a non-public site's pages) accepts it when the
  signature is valid, `site` is the requested site, and `iat` is less than
  `DROPSITE_EDGE_SESSION_SECONDS` old (default 3,600). It MAY also run the
  full access check, as the Docker edge does.
- **The server** (`/_ds/session`, `/_ds/files/...`) accepts it when the
  signature is valid, `site` and `sid` match the current incarnation, `iat` is
  within 7 days, and the access check passes now. When the cookie is valid
  but older than 10 minutes, the response sets a fresh one (new `iat`), so an
  open tab keeps the edge window current.

When the edge window has passed, the edge redirects to `/_ds/login`, which
goes through `/authorize` and comes back without showing anything as long as
the platform session is alive and access still holds.

The signing key is derived from `DROPSITE_AUTH_SECRET` with HKDF-SHA256 and
the label `dropsite site session v1`. Changing the secret signs everyone out
of every site.

## `GET /_ds/session`

Answers `200` with:

```json
{
  "site": "my-site",
  "apiUrl": "http://api.localhost:8080/v1",
  "visibility": "private",
  "user": {
    "id": "usr_...",
    "name": "Ana",
    "email": "ana@example.com",
    "image": null
  },
  "token": "ds_site_eyJ2Ijox...",
  "expiresAt": "2027-01-10T15:19:05Z",
  "limits": { "maxDocumentBytes": 262144, "maxUploadBytes": 10485760 }
}
```

- Without a valid site session (none, expired, or access no longer holds),
  `user`, `token` and `expiresAt` are `null`, and a stale cookie is cleared.
  The status is still `200`, so the SDK can tell "signed out" from an error.
- The response never includes the platform session or any account token.
- Only same-origin use is supported: the response has no CORS headers.

## `POST /_ds/logout`

Clears the site session (`Set-Cookie` with `Max-Age=0`) and answers `204`.
The request's `Origin` header MUST equal the site origin
(`403 forbidden_origin` otherwise), so another site cannot sign a visitor out.
The platform session on the API host is not affected; the next sign-in to the
site is silent if it is still alive.

## Site tokens

- Format: `ds_site_<payload>.<signature>`. Payload: `site`, `sid`, `sub`,
  `exp`. Signed with HMAC-SHA256 under a key derived from
  `DROPSITE_AUTH_SECRET` (label `dropsite site token v1`).
- Lifetime: 15 minutes (`DROPSITE_SITE_TOKEN_SECONDS`), returned as
  `expiresAt`.
- The API accepts one when the signature is valid, it has not expired, `site`
  and `sid` match the path's site and its current incarnation, and the access
  check passes now. If the user has lost access (invite removed, visibility
  changed, consent withdrawn) the answer is `403 site_access_denied`.
  Otherwise any failure is `401 unauthenticated`.
- The server stores nothing per site token, so they cannot be revoked one by
  one; losing access or rotating the secret stops them.

## CORS on the API

The data and files operations are called from site pages on another origin.
For requests to `/v1/sites/{site}/collections/...` and
`/v1/sites/{site}/files...`:

- If `Origin` equals `{site}`'s site origin, responses (including errors and
  preflights) carry `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`,
  and, on preflight (`OPTIONS`), `Access-Control-Allow-Methods: GET, POST,
PATCH, DELETE`, `Access-Control-Allow-Headers: Authorization, Content-Type`,
  `Access-Control-Max-Age: 600`. Preflight answers `204`.
- Any other `Origin` gets no CORS headers, and its preflight answers
  `403 origin_not_allowed`.
- `Access-Control-Allow-Credentials` is never sent. The API ignores cookies.

`PUT /v1/uploads/{uploadToken}` follows the same rule using the site bound in
the upload token, for file uploads only (`Access-Control-Allow-Methods: PUT`,
`Access-Control-Allow-Headers: Content-Type`). Deploy upload tokens get no
CORS headers.

Every other `/v1` operation sends no CORS headers: it is for the CLI, scripts
and the mobile app, not for site pages.

## Why sibling sites cannot act for each other

All sites share the apps domain, so to a browser they are the same site
(`SameSite` does not separate them). The design does not rely on it:

- `ds_site` is host-only, so it is never sent to another site's origin.
- A page on site B can make the browser request site A's `/_ds/session` with
  A's cookie, but cannot read the answer (no CORS).
- `/_ds/logout` checks `Origin`. `/_ds/login` and `/_ds/callback` only move
  the browser through the flow; a forged callback fails the `state` check.
- The API accepts site tokens, not cookies, and checks that the token's site
  is the path's site.
