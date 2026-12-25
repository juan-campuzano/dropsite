# Limits and errors

## Limits

Defaults come from the design doc. The operator can change each one with the
setting in the last column. The constants live in
`packages/server/src/limits.ts`.

| Limit                        | Default                      | Error when exceeded          | Setting                         |
| ---------------------------- | ---------------------------- | ---------------------------- | ------------------------------- |
| Sites per user               | 20                           | `403 site_limit_reached`     | `DROPSITE_MAX_SITES_PER_USER`   |
| Files per deploy             | 2,000                        | `413 too_many_files`         | `DROPSITE_MAX_FILES_PER_DEPLOY` |
| Size of one file             | 10 MiB (10,485,760)          | `413 file_too_large`         | `DROPSITE_MAX_FILE_BYTES`       |
| Total size of a deploy       | 50 MiB (52,428,800)          | `413 site_too_large`         | `DROPSITE_MAX_DEPLOY_BYTES`     |
| Request body (JSON)          | 4 MiB                        | `413 payload_too_large`      | not configurable                |
| Path length                  | 1,024 bytes, 255 per segment | `400 invalid_path`           | not configurable                |
| Pending deploy lifetime      | 1 hour                       | deploy becomes `expired`     | `DROPSITE_DEPLOY_TTL_SECONDS`   |
| Deploy records kept per site | at least 50                  | older records MAY be dropped | not configurable                |
| Name cooldown after deletion | 30 days                      | `409 site_name_unavailable`  | `DROPSITE_NAME_COOLDOWN_DAYS`   |

Limit errors carry `details` with `limit` (the setting name in camelCase, for
example `maxFileBytes`), `max` and, when known, `actual` and `path`.

## Rate limits

| Operation      | Default limit  | Key          |
| -------------- | -------------- | ------------ |
| `claimSite`    | 20 per hour    | user         |
| `createDeploy` | 60 per hour    | user         |
| Any API call   | 600 per minute | access token |

Rate limits use a sliding or fixed window, at the implementation's choice, and
answer `429 rate_limited` with a `Retry-After` header in seconds. Requests
rejected for authentication do not count. Upload requests count toward neither
limit. The settings are `DROPSITE_RATE_CLAIMS_PER_HOUR`,
`DROPSITE_RATE_DEPLOYS_PER_HOUR` and `DROPSITE_RATE_REQUESTS_PER_MINUTE`.

## Error format

Every error response from the API has `Content-Type: application/json` and this
body:

```json
{
  "error": {
    "code": "file_too_large",
    "message": "assets/video.mp4 is 14.2 MiB; the limit is 10 MiB per file.",
    "details": {
      "limit": "maxFileBytes",
      "max": 10485760,
      "actual": 14889779,
      "path": "assets/video.mp4"
    },
    "requestId": "req_7Qm2..."
  }
}
```

- `code` is stable and listed below. Clients branch on `code`, never on
  `message`.
- `message` is a human-readable English sentence. It MAY change.
- `details` is optional and specific to the code.
- `requestId` is also sent as the `X-Request-Id` response header and appears in
  the server's logs.

## Error catalog

| HTTP | Code                       | When                                                                                |
| ---- | -------------------------- | ----------------------------------------------------------------------------------- |
| 400  | `invalid_request`          | Malformed JSON, wrong types, missing or unknown required fields.                    |
| 400  | `invalid_site_name`        | The name breaks the [name rules](naming-and-ownership.md#name-rules).               |
| 400  | `visibility_not_supported` | A visibility other than `public` was requested in milestone 1.                      |
| 400  | `invalid_path`             | A manifest path breaks the [path rules](deploy-protocol.md#path-rules).             |
| 400  | `duplicate_path`           | The same path appears twice in a manifest.                                          |
| 401  | `unauthenticated`          | Missing, malformed, unknown or revoked access token.                                |
| 403  | `site_limit_reached`       | The caller already owns the maximum number of sites.                                |
| 403  | `invalid_upload_token`     | The upload token is malformed, has a bad signature or has expired.                  |
| 404  | `site_not_found`           | The site does not exist or is not the caller's.                                     |
| 404  | `deploy_not_found`         | The deploy does not exist or belongs to another site.                               |
| 404  | `not_found`                | No such route.                                                                      |
| 405  | `method_not_allowed`       | The route exists but not with this method.                                          |
| 409  | `site_name_taken`          | Another user owns the name.                                                         |
| 409  | `site_name_reserved`       | The name is reserved.                                                               |
| 409  | `site_name_unavailable`    | The name is in its post-deletion cooldown and the caller is not the previous owner. |
| 409  | `deploy_not_pending`       | Finalize on a superseded or expired deploy.                                         |
| 409  | `deploy_incomplete`        | Finalize while blobs are missing. `details.missing`: up to 100 hashes.              |
| 410  | `upload_expired`           | Upload to a deploy that is no longer pending.                                       |
| 413  | `payload_too_large`        | The request body is over 4 MiB.                                                     |
| 413  | `file_too_large`           | A manifest entry is over the per-file limit.                                        |
| 413  | `too_many_files`           | The manifest has more entries than allowed.                                         |
| 413  | `site_too_large`           | The manifest's total size is over the limit.                                        |
| 422  | `size_mismatch`            | An upload's length differs from the size bound to its token.                        |
| 422  | `hash_mismatch`            | An upload's SHA-256 differs from the hash bound to its token.                       |
| 429  | `rate_limited`             | A rate limit was hit. See `Retry-After`.                                            |
| 500  | `internal_error`           | Unexpected server error. The message does not include internals.                    |
| 503  | `service_unavailable`      | A dependency (database, storage) is unavailable. MAY carry `Retry-After`.           |

When a request breaks several rules, the server reports the first one in this
order: authentication, ownership (`site_not_found`), rate limit, body size,
schema, then the remaining validation in the order of the manifest.
