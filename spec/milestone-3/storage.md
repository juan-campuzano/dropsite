# `storage-s3`

Implements `SiteStorage` on one private S3 bucket and the CloudFront
KeyValueStore.

## Layout

| Key                                | Content                                                |
| ---------------------------------- | ------------------------------------------------------ |
| `sites/<name>/<deployId>/<path>`   | One version of a site. Only this prefix is ever served |
| `manifests/<name>/<deployId>.json` | The version's file list                                |
| `staging/<name>/<deployId>/<hash>` | Uploads of a pending deploy                            |
| `files/<name>/<fileId>`            | Committed user files                                   |
| `files-staging/<name>/<fileId>`    | Uploads of pending user files                          |

An S3 key holds 1,024 bytes and a site path may be that long on its own. A
path over 900 bytes is stored as `sites/<name>/<deployId>/_ds/long/<sha256 of
the path>`; `_ds` is reserved, so no site file can collide with it. The edge
function computes the same key.

## Uploads

`signUpload` and `signFileUpload` return a presigned `PUT` to the staging key,
with `content-type`, `content-length` and `x-amz-checksum-sha256` signed and
listed in `headers`. It expires at the deploy's or file's expiry, or earlier
if the signing credentials expire first; the client then deploys again.

S3 answers instead of the API, so the outcomes differ from
`PUT /uploads/{uploadToken}`, which AWS deployments do not serve:

| Case                                    | Docker               | AWS                                              |
| --------------------------------------- | -------------------- | ------------------------------------------------ |
| Accepted, or sent again                 | `204`                | `200`                                            |
| Content differs from the hash           | `422 hash_mismatch`  | `400 BadDigest`                                  |
| Length differs                          | `422 size_mismatch`  | `403`, the signature does not match              |
| URL altered or expired                  | `403`                | `403`                                            |
| Deploy superseded, site or file deleted | `410 upload_expired` | Accepted until the URL expires, and never served |

The last row is safe because finalize and complete check the state again, and
staging objects expire.

The bucket's CORS rule allows `PUT` with those headers from
`https://*.<apps-domain>`, for browser file uploads. It is not limited to one
site, as the URL itself is the credential.

## Deploys

- `listStagedBlobs` lists the staging prefix.
- `activate` copies every file of the manifest into the version's prefix, from
  staging or from the live version, setting `Content-Type` and
  `Cache-Control`; writes the manifest; then points the site's entry at the
  new deploy id. That single update is the switch.
- The previous version is kept until the next activate, so requests in flight
  and edges that have not caught up still find it. Older ones are deleted.
- `activate` is safe to repeat after a timeout or crash.

## Visibility and removal

- `setVisibility(site, visibility, siteId)` writes the entry. It creates it
  when a name is claimed.
- `removeSite` deletes the entry first, which stops serving, then the objects.
- Concurrent updates of the store are retried on an entity tag conflict.
- `dropsite-server sites sync` rebuilds every entry and the session key from
  the registry, for recovery and key rotation.

## User files

`statFile` reads the object's size and stored SHA-256, `commitFile` copies it
out of staging, and `readFile` streams it. Files are served by the API at
`/_ds/files/...` with a streamed response and the milestone 2 rules; the edge
cannot reach their prefix.

## Cleanup

A bucket lifecycle rule deletes `staging/` and `files-staging/` objects after
one day, whatever else happens.
