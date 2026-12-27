# The mobile app

A Flutter app for Android and iOS that does from a phone what the CLI does for
a finished folder: manage sites and deploy a zip. It is one more client of the
API and works against any dropsite instance.

## Sign-in for native apps

Authorization code with PKCE through the system browser.

1. The app opens `<api-origin>/authorize/app` with `redirect_uri`, `state`,
   `code_challenge`, `code_challenge_method=S256` and `client_name`.
2. `redirect_uri` MUST be exactly `dropsite://auth` and the method `S256`;
   otherwise the page shows an error and redirects nowhere.
3. Without a platform session, the visitor signs in first.
4. The page names the app's `client_name` and says it will manage the
   account's sites. **Approve** redirects to `redirect_uri` with `code` and
   `state`; **Deny** with `error=access_denied` and `state`. It is never
   skipped, because any app on a phone can claim a custom scheme.
5. The app calls `POST /auth/app/token` `{"code", "codeVerifier"}`. The code is
   single use and valid 60 seconds. A wrong or used code, or verifier, is
   `400 invalid_grant`.
6. The answer is `{"token": "ds_app_...", "tokenId", "user"}`.

`ds_app_` tokens are account tokens of kind `app`: same operations, listing,
revocation, per-user limit and 90 day idle expiry as `cli` tokens. Each phone
shows in `GET /tokens` under its `client_name`.

## Zip deploys

Uploading one archive works better from a phone than hundreds of files.

1. `POST /sites/{site}/deploys/archive` `{"size", "sha256"}` answers `201` with
   a pending deploy (`fileCount: 0`) and one `upload`. It counts and supersedes
   like any deploy. `size` is at most the deploy size limit (50 MiB).
2. The client uploads the zip to `upload.url`.
3. `POST .../finalize` unpacks it on the server, checks it and makes it live,
   atomically as far as the storage adapter is
   ([deploy protocol](../milestone-1/deploy-protocol.md#atomic-switch)).

Rules for the archive:

- A zip with stored or deflated entries. Among the entries to deploy, encrypted
  ones, symbolic links and other special files are `400 invalid_archive`
  (`details.reason`).
- At most 50 entries for each file a deploy may have (100,000 by default),
  ignored ones included (`400 invalid_archive`).
- Entries the CLI would not deploy are ignored: `.git/`, `node_modules/`, dot
  names (except `.well-known` at the root), `dropsite.json`, `.DS_Store`,
  `Thumbs.db`, `AGENTS.md` and `CLAUDE.md` at the root, and also `__MACOSX/`.
- If every remaining file is under one top folder, that folder is removed, so
  a zipped folder deploys its contents.
- Paths follow the [manifest path rules](../milestone-1/deploy-protocol.md#path-rules)
  (`400 invalid_path`), with no duplicates and at least one file.
- The deploy limits on file count, file size and total size apply to the
  unpacked bytes. The server counts while it unpacks and stops at the limit,
  whatever the archive's headers claim.
- On a refusal the deploy stays `pending`, and the live site is untouched.

## Dart client

`packages/client-dart` (`dropsite_client`) covers the operations the app uses:
sign-in exchange, `me`, sites, deploy history, zip deploy, invites,
visibility, the AI switch and usage, and token revocation. Errors are a
`DropsiteException` with the API's `code`, `status` and `message`. Its tests
run in CI against the Docker setup.

## Screens

| Screen  | Does                                                                                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect | Takes the instance URL, checks `/healthz`, starts sign-in                                                                                                           |
| Sites   | Lists sites with visibility and last deploy; creates one                                                                                                            |
| Site    | Opens and shares the URL (with a QR code), changes visibility, manages invites, turns AI on and shows usage, deploys a zip, lists deploys, deletes after confirming |
| Account | Shows who is signed in; signs out, which revokes the token                                                                                                          |

- The token is kept in the platform keystore (`flutter_secure_storage`), never
  in preferences or logs.
- The app requires `https`. Debug builds also allow `http` to a local
  instance.
- UI is built with `material_ui`. English only.

## Distribution

The app is built from source and not published to a store. CI analyzes, tests
and builds a debug APK. On Android, the operator installs that kind of build.
On iOS, the operator builds with Xcode: with a free Apple ID the app stops
opening after
[7 days](https://developer.apple.com/support/compare-memberships) until it is
installed again; the
[Apple Developer Program](https://developer.apple.com/programs/) (99 USD a
year) removes that limit. Publishing to either store is a later decision.
