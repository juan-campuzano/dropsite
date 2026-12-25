# Deploy protocol

A deploy replaces **all** of a site's files with the set described by a
manifest. It has three steps:

1. **Create** (`POST /sites/{site}/deploys`): the client sends the manifest. The
   server answers with upload URLs for the blobs it does not have yet.
2. **Upload**: the client `PUT`s each requested blob to its URL.
3. **Finalize** (`POST /sites/{site}/deploys/{deployId}/finalize`): the server
   checks that every blob is present and switches the site to the new files in
   one step.

Until finalize succeeds, visitors keep seeing the previous version. After it
succeeds, they see exactly the files in the manifest: files that are not in the
manifest are no longer served.

## Manifest

```json
{
  "files": [
    { "path": "index.html", "hash": "9f86d081...0f00a08", "size": 1532 },
    { "path": "assets/app.js", "hash": "2c26b46b...25ae", "size": 48211 }
  ]
}
```

- `files` is the complete file set of the new version, with 1 to 2,000 entries
  (default limit).
- `hash` is the lowercase hex SHA-256 of the file's bytes.
- `size` is the file's length in bytes, from 0 to 10 MiB (default limit).
- The sum of all `size` values is at most 50 MiB (default limit).
- Paths are unique within a manifest. A duplicate fails with
  `400 duplicate_path`.
- Several paths MAY share a hash. The blob is uploaded once.

### Path rules

A path is the file's location relative to the site root, as it will appear in
the URL. A valid path:

1. Is a relative POSIX path: segments separated by `/`, no leading or trailing
   `/`, no empty segments (`a//b`).
2. Has no `.` or `..` segments.
3. Contains no backslash `\`, no NUL and no other control characters
   (U+0000 to U+001F and U+007F).
4. Is valid UTF-8, at most 1,024 bytes in total and at most 255 bytes per
   segment.
5. Does not start with the segment `_ds`. The `/_ds/` prefix is reserved for
   platform routes such as the sign-in callback in milestone 2.

Paths are case-sensitive. Segments that start with a dot are allowed (for
example `.well-known/security.txt`). The CLI decides which local files to
include; the server accepts any valid path.

An invalid path fails the whole request with `400 invalid_path`. The error's
`details` carry the offending `path` and a `reason` (`absolute`, `empty_segment`,
`dot_segment`, `backslash`, `control_character`, `too_long`, `segment_too_long`,
`reserved_prefix`, `invalid_utf8`).

A site without `index.html` at its root is valid; its root URL answers `404`.
The CLI warns about it.

## Create

`POST /sites/{site}/deploys` with the manifest.

The server, in this order:

1. Authenticates the caller and checks that the caller owns the site
   (`401 unauthenticated`, `404 site_not_found`).
2. Applies the deploy rate limit (`429 rate_limited`).
3. Validates the request body: size (`413 payload_too_large`, default 4 MiB),
   schema (`400 invalid_request`), paths (`400 invalid_path`,
   `400 duplicate_path`) and limits (`413 file_too_large`,
   `413 too_many_files`, `413 site_too_large`).
4. Marks any other `pending` deploy of the same site as `superseded`. A site has
   at most one pending deploy; the newest one wins. Upload URLs of a superseded
   deploy stop working.
5. Computes the **needed blobs**: the distinct hashes in the manifest that are
   not part of the site's live deploy.
6. Records the deploy with status `pending` and an expiry (default 1 hour), and
   returns `201` with the deploy and one upload per needed blob.

```json
{
  "id": "dep_01JH2K8V5XQ3",
  "site": "my-site",
  "status": "pending",
  "createdAt": "2027-01-10T15:04:05Z",
  "expiresAt": "2027-01-10T16:04:05Z",
  "fileCount": 2,
  "totalBytes": 49743,
  "uploads": [
    {
      "hash": "2c26b46b...25ae",
      "size": 48211,
      "method": "PUT",
      "url": "http://api.localhost:8080/v1/uploads/eyJhbGciOi...",
      "headers": { "content-type": "application/octet-stream" },
      "expiresAt": "2027-01-10T16:04:05Z"
    }
  ]
}
```

If nothing is needed (for example a redeploy that only renames files),
`uploads` is empty and the client can finalize right away.

## Upload

For each entry in `uploads`, the client sends the blob's bytes with the given
`method`, to the given `url`, with exactly the given `headers` and no
`Authorization` header. Clients MUST treat `url` as opaque: with `storage-fs` it
points at the API's `PUT /uploads/{uploadToken}`, and with `storage-s3`
(milestone 3) it is a presigned S3 URL.

Upload URLs are valid until the deploy's `expiresAt`, and only while the deploy
is `pending`.

### `PUT /uploads/{uploadToken}` (storage-fs)

When the storage adapter receives uploads through the API, the server:

1. Verifies the token's signature and that it has not expired
   (`403 invalid_upload_token`). The token binds the site, the deploy, the hash
   and the size, and MUST NOT be guessable or reusable for anything else.
2. Checks that the deploy is still `pending` (`410 upload_expired` otherwise).
3. Streams the body to the deploy's staging area, stopping as soon as it
   exceeds the bound size (`422 size_mismatch`).
4. Compares the received length and SHA-256 with the bound values
   (`422 size_mismatch`, `422 hash_mismatch`). On a mismatch the staged bytes
   are discarded.
5. Answers `204`.

Uploading the same blob again with a valid token answers `204` and leaves the
staged blob unchanged, so clients can retry safely.

## Finalize

`POST /sites/{site}/deploys/{deployId}/finalize` with an empty body.

1. Same authentication and ownership checks as create. An unknown deploy, or one
   that belongs to another site, is `404 deploy_not_found`.
2. If the deploy is `finalized`, answer `200` with it, unchanged. Finalize is
   idempotent so a client can retry after a network error. It does not make an
   older finalized deploy live again.
3. If the deploy is `superseded` or `expired`: `409 deploy_not_pending`.
4. Check that every hash in the manifest is available, either staged for this
   deploy or part of the live deploy, with the right size. If any is missing:
   `409 deploy_incomplete`, with `details.missing` listing up to 100 missing
   hashes. The deploy stays `pending`, so the client can upload them and
   finalize again.
5. Make the manifest live in one atomic step (see below), set the deploy's
   status to `finalized` and `finalizedAt`, make it the site's
   `liveDeployId`, and answer `200` with the deploy and the site `url`.
6. Remove blobs that the new live deploy no longer references, and the staging
   area. This MAY happen after the response.

Two concurrent finalize calls for the same deploy MUST make it live once; both
callers get `200`.

### Atomic switch

- With `storage-fs` the switch MUST be atomic: a visitor gets either the full
  previous version or the full new version, never a mix, and never a `404` for
  a file that exists in both. The reference design builds the new version in
  `versions/<deployId>/` (hard links to existing blobs plus the staged ones)
  and swaps the `current` symbolic link with a rename.
- Other storage adapters SHOULD be atomic and MUST document their consistency
  window. For S3 and CloudFront (milestone 3) that window is the cache
  invalidation time.

## Deploy states

```
            create
              │
              ▼
          ┌───────┐  finalize   ┌───────────┐
          │pending│────────────►│ finalized │
          └───────┘             └───────────┘
           │     │
 newer     │     │ expiresAt passed,
 deploy    │     │ or site deleted
 created   ▼     ▼
  ┌──────────┐ ┌─────────┐
  │superseded│ │ expired │
  └──────────┘ └─────────┘
```

`finalized` is permanent. Whether a finalized deploy is the one being served is
given by the site's `liveDeployId`, not by the deploy's status. The server MAY
mark an expired deploy lazily, the next time it is read or used, as long as it
behaves as expired from `expiresAt` on.

## Deploy history

`GET /sites/{site}/deploys` lists the site's deploys, newest first, with cursor
pagination (`limit` 1 to 100, default 20; `cursor` from the previous page's
`nextCursor`). Each item has `id`, `status`, `createdAt`, `createdBy` (user id),
`finalizedAt`, `fileCount` and `totalBytes`. Upload URLs are only returned by
create.

`GET /sites/{site}/deploys/{deployId}` returns one deploy.

The server keeps at least the 50 most recent deploy records per site. Only the
live deploy's files are kept: there is no rollback in milestone 1.

## Concurrency summary

| Situation                                | Result                                    |
| ---------------------------------------- | ----------------------------------------- |
| Two creates for the same site            | The later one supersedes the earlier one. |
| Upload to a superseded or expired deploy | `410 upload_expired`                      |
| Finalize a superseded or expired deploy  | `409 deploy_not_pending`                  |
| Finalize twice                           | Both `200`, one switch.                   |
| Site deleted while a deploy is pending   | The deploy becomes `expired`.             |
