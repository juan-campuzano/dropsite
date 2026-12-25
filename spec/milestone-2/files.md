# User files (`files`)

Sites can let their users upload files (pictures, documents, attachments)
and serve them back under the site's own origin. Uploads reuse the signed
upload URLs of [milestone 1 deploys](../milestone-1/deploy-protocol.md#upload):
the API decides what may be uploaded, and the client sends the bytes straight
to the URL it gets back.

## Model

| Field         | Meaning                                                                      |
| ------------- | ---------------------------------------------------------------------------- |
| `id`          | Opaque, URL-safe, unique within the site (for example `file_01JH2M...`).     |
| `name`        | File name given by the uploader, used in the URL and in downloads.           |
| `size`        | Bytes, 0 to 10 MiB (default).                                                |
| `contentType` | The type the uploader declared, for example `image/png`.                     |
| `sha256`      | Lowercase hex SHA-256 of the content.                                        |
| `ownerId`     | Id of the uploader.                                                          |
| `status`      | `pending` until the upload is confirmed, then `ready`.                       |
| `createdAt`   | When the upload was requested.                                               |
| `url`         | `<site-origin>/_ds/files/<id>/<percent-encoded name>`. Present once `ready`. |

### Names and types

- `name`: 1 to 255 bytes of UTF-8, no `/`, `\`, NUL or other control
  characters, not `.` or `..` (`400 invalid_file_name`).
- `contentType`: `type/subtype` with optional parameters, lowercase, at most
  127 characters (`400 invalid_request`). It is stored as declared; how it is
  served is decided by the [serving rules](#serving), not by trust in the
  uploader.

## Upload protocol

1. **Create**: `POST /sites/{site}/files` with
   `{"name", "size", "contentType", "sha256"}`. The server checks access and
   limits, records a `pending` file and answers `201`:

   ```json
   {
     "file": {
       "id": "file_01JH2M...",
       "name": "cat.png",
       "size": 48211,
       "contentType": "image/png",
       "sha256": "2c26...",
       "ownerId": "usr_...",
       "status": "pending",
       "createdAt": "2027-01-10T15:04:05Z"
     },
     "upload": {
       "method": "PUT",
       "url": "http://api.localhost:8080/v1/uploads/eyJ...",
       "headers": { "content-type": "image/png" },
       "expiresAt": "2027-01-10T16:04:05Z",
       "hash": "2c26...",
       "size": 48211
     }
   }
   ```

   `upload` has the milestone 1 `Upload` shape. With `storage-fs` its URL is
   `PUT /uploads/{uploadToken}` on the API, with a token that binds the site
   incarnation, the file id, the hash, the size and the content type. The same
   validation as for deploy blobs applies (`403 invalid_upload_token`,
   `410 upload_expired` once the file is no longer pending,
   `422 size_mismatch`, `422 hash_mismatch`). Uploading again with the same
   token answers `204` and changes nothing.

2. **Upload**: the client sends the bytes with `upload.method` to `upload.url`
   with exactly `upload.headers` and no `Authorization` header. Browsers may
   do this from the site origin (CORS, see
   [site-sign-in.md](site-sign-in.md#cors-on-the-api)).

3. **Complete**: `POST /sites/{site}/files/{fileId}/complete`, empty body. If
   the content is stored with the right size and hash, the file becomes
   `ready` and the answer is `200` with the file and its `url`. If not:
   `409 file_incomplete`. Completing a `ready` file again answers `200`
   unchanged.

A `pending` file that is not completed within 1 hour is deleted with its
staged bytes, and stops counting toward quotas. Only `ready` files appear in
lists and are served.

## Other operations

| Operation                             | Effect                                                                                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /sites/{site}/files`             | Ready files the caller can read, newest first: `{"files": [...], "nextCursor"}`. Takes `limit` (1 to 100, default 50), `cursor` and `owner=me`. |
| `GET /sites/{site}/files/{fileId}`    | One file (pending ones only for their uploader). `404 file_not_found` otherwise.                                                                |
| `DELETE /sites/{site}/files/{fileId}` | Deletes it. `204`. Allowed for the uploader and the site owner (`403 not_file_owner` otherwise).                                                |

After a delete, `url` answers the platform 404 within the files cache window
(5 minutes, see below); the API forgets the file at once.

## Who may do what

Files follow the site's visibility like documents with `visibility: site`
(there are no owner-only files in milestone 2):

| Action               | Allowed for                                                                  |
| -------------------- | ---------------------------------------------------------------------------- |
| Read (API and `url`) | Anyone who can read the site's data; anonymous visitors only on public sites |
| Create, complete     | Signed-in users who can use the site                                         |
| Delete               | The uploader and the site owner                                              |

Creating a file counts toward the same write rate limit as documents
(60 per minute per user per site).

## Limits

| Limit                        | Default               | Error                                                 | Setting                          |
| ---------------------------- | --------------------- | ----------------------------------------------------- | -------------------------------- |
| Size of one file             | 10 MiB (10,485,760)   | `413 file_too_large`, `limit: maxUploadBytes`         | `DROPSITE_MAX_UPLOAD_BYTES`      |
| Bytes of all files of a site | 200 MiB (209,715,200) | `403 upload_quota_exceeded`                           | `DROPSITE_MAX_SITE_UPLOAD_BYTES` |
| Files per site               | 5,000                 | `403 upload_quota_exceeded`, `limit: maxFilesPerSite` | `DROPSITE_MAX_FILES_PER_SITE`    |

Pending files count toward the site's quota until they complete or expire, so
concurrent uploads cannot overshoot it.

## Serving

`GET` or `HEAD` `<site-origin>/_ds/files/{fileId}/{name}`:

1. Access: the site's visibility rules, with the site session cookie for
   non-public sites. Without access on a non-public site: `302` to
   `/_ds/login?return=...` like any other path. A missing, pending or deleted
   file, or a `name` that differs from the file's name: the platform 404.
2. Headers on every file response:
   - `X-Content-Type-Options: nosniff`
   - `Content-Security-Policy: default-src 'none'; sandbox`
   - `Cache-Control: public, max-age=300` on public sites,
     `private, max-age=300` otherwise
   - `ETag` (the file's `sha256`, quoted), with `304` for a matching
     `If-None-Match`
3. **Inline types.** Files whose declared type is one of `image/png`,
   `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `audio/mpeg`,
   `audio/ogg`, `audio/wav`, `video/mp4`, `video/webm`, `application/pdf` or
   `text/plain` are served with that `Content-Type` (`text/plain` with
   `; charset=utf-8`) and `Content-Disposition: inline`.
4. **Everything else**, including `text/html` and `image/svg+xml`, is served
   as `Content-Type: application/octet-stream` with
   `Content-Disposition: attachment; filename*=UTF-8''<name>`.

This keeps an uploaded file from running script on the site's origin, where
it could read the visitor's site token.

## Storage

Files live beside the site's deploys but are not part of them: a new deploy
never removes files. Deleting the site removes all its files. With
`storage-fs` the server reads files from the sites volume and serves them
itself (through the edge's `/_ds/` pass-through); other adapters may serve
them from their own storage as long as the rules above hold.

Out of scope for milestone 2: owner-only files, image resizing, renaming,
replacing a file's content, and resumable uploads.
