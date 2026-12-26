---
name: dropsite-files
description: Use when a page lets visitors upload files (images, PDFs, audio) with dropsite.files, or shows uploaded files, including serving rules and limits.
---

# User files with dropsite.files

```js
const file = await dropsite.files.upload(input.files[0]);
// { id, name, size, contentType, sha256, ownerId, status: "ready", url, createdAt }
img.src = file.url;

await dropsite.files.upload(blob, { name: "drawing.png" });
const again = await dropsite.files.get(file.id); // null if missing
const { files, nextCursor } = await dropsite.files.list({ owner: "me" });
await dropsite.files.delete(file.id);
```

- `upload` takes a `File` or `Blob`, checks its size first (`file_too_large`
  without contacting the server), and resolves once the file is stored. The
  name defaults to the file's name, or `upload` for a plain `Blob`; the type
  is `file.type` or `application/octet-stream`.
- Uploading needs a signed-in visitor (`unauthenticated` otherwise).
- `url` is on the site itself (`/_ds/files/<id>/<name>`) and follows the
  site's visibility: on a non-public site only people who can open the site
  can load it.
- Store the `id` (or `url`) in a document to link a file to your data.

## How files are served

Shown in the page (`Content-Disposition: inline`): `image/png`, `image/jpeg`,
`image/gif`, `image/webp`, `image/avif`, `audio/mpeg`, `audio/ogg`,
`audio/wav`, `video/mp4`, `video/webm`, `application/pdf`, `text/plain`.

Everything else, including HTML and SVG, is served as a download, so an
upload can never run script on the site. To show user-made SVG or HTML,
render it from a document instead of a file.

## Limits (defaults; this instance may set others)

10 MiB per file, 200 MiB and 5,000 files per site, 60 uploads per minute per
user. The real per-file limit is in the session: `limits.maxUploadBytes`.

## Errors

`file_too_large` (413), `upload_quota_exceeded` (403, `details.limit` says
which), `unauthenticated` (401), `rate_limited` (429, `retryAfter`),
`file_not_found` (404; `get` resolves to `null` instead). Only the uploader
and the site owner may delete a file.
