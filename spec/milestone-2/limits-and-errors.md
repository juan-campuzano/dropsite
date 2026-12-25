# Limits and errors in milestone 2

The [milestone 1 limits, rate limits and error format](../milestone-1/limits-and-errors.md)
still hold. This document adds to them. Defaults for documents, writes and
uploads come from the design doc; the constants live in
`packages/server/src/limits.ts`.

## New limits

| Limit                             | Default                  | Error when exceeded                                       | Setting                             |
| --------------------------------- | ------------------------ | --------------------------------------------------------- | ----------------------------------- |
| Documents per site                | 10,000                   | `403 document_limit_reached`                              | `DROPSITE_MAX_DOCUMENTS_PER_SITE`   |
| Size of one document              | 256 KiB (262,144)        | `413 document_too_large`                                  | `DROPSITE_MAX_DOCUMENT_BYTES`       |
| Nesting depth of a document       | 32                       | `400 invalid_document`                                    | not configurable                    |
| Collections per site              | 100                      | `403 collection_limit_reached`                            | `DROPSITE_MAX_COLLECTIONS_PER_SITE` |
| Size of one user file             | 10 MiB (10,485,760)      | `413 file_too_large` (`limit: maxUploadBytes`)            | `DROPSITE_MAX_UPLOAD_BYTES`         |
| Bytes of user files per site      | 200 MiB (209,715,200)    | `403 upload_quota_exceeded` (`limit: maxSiteUploadBytes`) | `DROPSITE_MAX_SITE_UPLOAD_BYTES`    |
| User files per site               | 5,000                    | `403 upload_quota_exceeded` (`limit: maxFilesPerSite`)    | `DROPSITE_MAX_FILES_PER_SITE`       |
| Pending user file lifetime        | 1 hour                   | the file is deleted                                       | not configurable                    |
| Invites per site                  | 100                      | `403 invite_limit_reached`                                | `DROPSITE_MAX_INVITES_PER_SITE`     |
| Unrevoked account tokens per user | 50                       | `403 token_limit_reached`                                 | not configurable                    |
| CLI token idle expiry             | 90 days                  | the token stops working                                   | `DROPSITE_CLI_TOKEN_IDLE_DAYS`      |
| Site token lifetime               | 15 minutes               |                                                           | `DROPSITE_SITE_TOKEN_SECONDS`       |
| Site session lifetime (server)    | 7 days                   | `/_ds/session` reports no user                            | `DROPSITE_SITE_SESSION_DAYS`        |
| Site session window (edge)        | 1 hour                   | the edge sends the visitor through `/_ds/login`           | `DROPSITE_EDGE_SESSION_SECONDS`     |
| Platform session lifetime         | 30 days, extended on use | sign in again                                             | not configurable                    |
| Authorization code lifetime       | 60 seconds               | the callback shows the expired-link page                  | not configurable                    |
| Device code lifetime              | 10 minutes               | `400 expired_token`                                       | not configurable                    |

Limit errors carry `details` with `limit`, `max` and, when known, `actual`, as
in milestone 1.

## New rate limits

| Operation                               | Default limit     | Key                  | Setting                                              |
| --------------------------------------- | ----------------- | -------------------- | ---------------------------------------------------- |
| Document writes and file creates        | 60 per minute     | user and site        | `DROPSITE_RATE_WRITES_PER_MINUTE`                    |
| Any API call with a site token          | 600 per minute    | user and site        | `DROPSITE_RATE_REQUESTS_PER_MINUTE` (shared setting) |
| Anonymous reads of a public site's data | 300 per minute    | client IP and site   | `DROPSITE_RATE_ANONYMOUS_PER_MINUTE`                 |
| `POST /auth/device`                     | 10 per hour       | client IP            | not configurable                                     |
| Sign-in attempts                        | 10 per 15 minutes | email, and client IP | not configurable                                     |

The client IP is the connecting address, or the address in
`X-Forwarded-For` added by a trusted proxy (Caddy in the Docker setup).

## Error catalog additions

| HTTP | Code                       | When                                                                                          |
| ---- | -------------------------- | --------------------------------------------------------------------------------------------- |
| 400  | `invalid_collection_name`  | The collection name breaks the [rules](data.md#collection-names).                             |
| 400  | `invalid_document`         | Document data or a patch is not a JSON object, or is nested too deeply.                       |
| 400  | `invalid_email`            | An invite email is not a valid address.                                                       |
| 400  | `invalid_file_name`        | A file name breaks the [rules](files.md#names-and-types).                                     |
| 400  | `authorization_pending`    | Device flow: not approved yet.                                                                |
| 400  | `slow_down`                | Device flow: polled too soon.                                                                 |
| 400  | `access_denied`            | Device flow: the user denied it.                                                              |
| 400  | `expired_token`            | Device flow: the code pair expired.                                                           |
| 400  | `invalid_device_code`      | Device flow: unknown or already exchanged device code.                                        |
| 403  | `publishing_not_allowed`   | `POST /sites` by a user who is not a publisher.                                               |
| 403  | `token_not_allowed`        | The token's kind cannot call this operation, or an account token on another user's site data. |
| 403  | `site_access_denied`       | A site token whose user no longer has access to the site.                                     |
| 403  | `not_document_owner`       | Updating or deleting a document of another user, without being the site owner.                |
| 403  | `not_file_owner`           | Deleting a file of another user, without being the site owner.                                |
| 403  | `document_limit_reached`   | The site holds the maximum number of documents.                                               |
| 403  | `collection_limit_reached` | The site holds the maximum number of collections.                                             |
| 403  | `upload_quota_exceeded`    | The site's user files would exceed their byte or count quota.                                 |
| 403  | `invite_limit_reached`     | The site has the maximum number of invites.                                                   |
| 403  | `token_limit_reached`      | The user holds the maximum number of account tokens.                                          |
| 403  | `origin_not_allowed`       | CORS preflight from an origin that is not the site's.                                         |
| 403  | `forbidden_origin`         | `POST /_ds/logout` (or a platform page form) with a wrong or missing `Origin`.                |
| 404  | `document_not_found`       | No such document, or the caller cannot read it.                                               |
| 404  | `file_not_found`           | No such file, or the caller cannot read it.                                                   |
| 404  | `invite_not_found`         | The email is not on the invite list.                                                          |
| 404  | `token_not_found`          | No such token among the caller's.                                                             |
| 404  | `consent_not_found`        | The caller has not consented to that site.                                                    |
| 409  | `file_incomplete`          | Completing a file whose content is not stored yet, or does not match.                         |
| 413  | `document_too_large`       | The document is over the size limit.                                                          |

Retired: `400 visibility_not_supported` (milestone 1 only).

`413 file_too_large`, `403 invalid_upload_token`, `410 upload_expired`,
`422 size_mismatch` and `422 hash_mismatch` keep their milestone 1 meaning and
also apply to user files.

### Order of checks

For data and files operations the server reports the first failure in this
order: authentication (`401`), token kind and site match (`403
token_not_allowed`, `404 site_not_found`), access (`403 site_access_denied`),
rate limit, body size, schema, then the operation's own rules (names, data,
ownership, quotas).
