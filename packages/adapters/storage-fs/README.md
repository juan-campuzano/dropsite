# @dropsite/adapter-storage-fs

`SiteStorage` on the local file system, used by the Docker setup. The edge
(Caddy) serves `<root>/<site>/current/` straight from disk.

```
<root>/<site>/current -> versions/<deployId>   swapped with one rename
<root>/<site>/versions/<deployId>/<path...>     hard links into blobs/
<root>/<site>/manifests/<deployId>.json         the version's file list
<root>/<site>/staging/<deployId>/<hash>         uploads of a pending deploy
<root>/<site>/blobs/<hash>                      content-addressed store
<root>/.trash/                                  deleted sites, removed in the background
```

- **Uploads.** `signUpload` returns `<apiBaseUrl>/uploads/<token>`. The token
  is `<base64url claims>.<HMAC-SHA256>` and binds the site, deploy, hash,
  size and expiry; the signature covers the exact token text.
  `acceptUpload` streams the body to staging, stops as soon as it is longer
  than the bound size, and checks length and SHA-256 before keeping it.
- **Atomic switch.** `activate` builds `versions/<deployId>` from hard links,
  writes the manifest, then renames a new symlink over `current`. A visitor
  sees the old version or the new one, never a mix.
- **Garbage collection.** Versions, manifests and blobs the live version no
  longer needs are removed 10 seconds after a switch (`gcDelayMs`), so
  requests that already resolved `current` can finish. Staging folders older
  than two hours go too.
- **Safety.** Site names, deploy ids, hashes and every path are checked; a
  path that would land outside the version folder is refused before anything
  is written. Operations on one site run one at a time.
