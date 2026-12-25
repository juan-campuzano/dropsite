# Edge changes in milestone 2

The [milestone 1 edge rules](../milestone-1/edge.md) still hold, with these
changes. Numbers refer to the sections of that document.

## Platform routes (changes 3.2)

A request whose path starts with `/_ds/` is answered by the platform:

- The routes listed in [site-sign-in.md](site-sign-in.md#platform-routes-on-a-site)
  are passed to the server with the original `Host`, method, path, query and
  cookies. They are handled the same way for every visibility, before any
  visibility check.
- Any other `/_ds/` path, and `/_ds/` itself, is the platform 404.
- Methods other than those listed for a route get `405` with the route's
  `Allow` header.

## Visibility (new section, before 3.3)

For any other path, after the host checks of section 1:

1. **Public site:** served exactly as in milestone 1.
2. **Private or signed-in site:**
   - `GET` or `HEAD` with a site session the edge accepts (see
     [site-sign-in.md](site-sign-in.md#site-session-cookie)): served as in
     milestone 1 (sections 3 and 4), with the cache changes below.
   - `GET` or `HEAD` without one: `302` with
     `Location: /_ds/login?return=<path and query, percent-encoded>`,
     `Cache-Control: no-store`, and no body beyond a short HTML link. This
     includes paths that would be not found, so the answer does not reveal
     which files exist.
   - Other methods: `405` as in milestone 1.
   - A private or signed-in site with no live deploy, after a valid session:
     the platform 404, as in milestone 1.
3. When the edge cannot check a session (in the Docker setup, the server is
   down), non-public sites answer `503` with `Cache-Control: no-store` and a
   short HTML body. They never fall back to serving the files. Public sites
   are not affected (M1-EDGE-016 still holds).

Unclaimed, reserved and invalid names stay the platform 404 for every path.
A private site's name is not secret (anyone can find out it is taken by trying
to claim it), so redirecting to sign-in for a claimed name reveals nothing new.

## Cookies (changes 4)

The edge sets or clears cookies only through the platform routes
`/_ds/login` (`ds_auth`), `/_ds/callback`, `/_ds/session` and `/_ds/logout`
(`ds_site`). Responses that serve site files never carry `Set-Cookie`.

## Caching for non-public sites (changes 4)

Files of private and signed-in sites are served with:

- `Cache-Control: private, no-cache` for HTML,
- `Cache-Control: private, max-age=60` for other files,

so shared caches never keep them. Public sites keep the milestone 1 values.

## Freshness (changes 6)

- A visibility change applies to the edge as described in
  [visibility-and-access.md](visibility-and-access.md#when-a-change-takes-effect).
- With `storage-fs`, the visibility the edge uses is written by
  `SiteStorage.setVisibility` before `PATCH /sites/{site}` answers.

## Docker edge

Caddy decides from a marker that `storage-fs` keeps in the site folder
whether a site is public (see [docker.md](docker.md)). For a non-public site
it asks the server, with Caddy's `forward_auth`, on an internal port that is
not published outside the Compose network. The server verifies the cookie and
runs the access check, so revocation is immediate in the Docker setup. Public
sites never involve the server.
