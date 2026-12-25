# Site names and ownership

## Name rules

A site name is a single DNS label that becomes the subdomain
`<name>.<apps-domain>`.

A valid name:

1. Is 3 to 63 characters long.
2. Uses only lowercase ASCII letters `a-z`, digits `0-9` and hyphens `-`.
3. Does not start or end with a hyphen.
4. Does not contain two hyphens in a row. This also rules out punycode labels
   (`xn--...`), so a name can never render as a look-alike Unicode domain.

As a regular expression with length bounds:
`^[a-z0-9]+(?:-[a-z0-9]+)*$`, length 3 to 63.

The server MUST NOT normalize names: `My-Site` is rejected with
`invalid_site_name`, not lowercased. The CLI MAY suggest the lowercase form in
its error message.

Names are not secret. Anyone can find out whether a name is taken by trying to
claim it.

## Reserved names

These names can never be claimed, by anyone:

```
abuse admin api app assets auth cdn dashboard docs dropsite ftp help
login mail panel root security smtp static status support www
```

The operator MAY add names with the `DROPSITE_RESERVED_NAMES` setting
(comma-separated). For example, the maintainer's instance adds `medium`. The
operator cannot remove built-in reserved names.

Claiming a reserved name fails with `409 site_name_reserved`. The edge answers
`404` for reserved names (see [edge.md](edge.md)).

## Claiming a name

`POST /sites` with `{"name": "<name>"}` claims a name for the caller.

- If the name is invalid: `400 invalid_site_name`.
- If the name is reserved: `409 site_name_reserved`.
- If another user owns the name: `409 site_name_taken`.
- If the name was deleted less than 30 days ago by another user:
  `409 site_name_unavailable` (see [Deletion](#deletion)).
- If the caller already owns the name: `200` with the existing site. Claiming is
  idempotent for the owner, so the CLI can claim before every first deploy
  without checking first.
- If the caller already owns the maximum number of sites (default 20):
  `403 site_limit_reached`.
- Otherwise: `201` with the new site. The site has no live deploy yet, and the
  edge answers `404` for it until the first deploy is finalized.

Two concurrent claims of the same free name MUST result in exactly one `201`;
the other caller gets `409 site_name_taken`. Implementations rely on a unique
constraint, not on a check-then-insert.

## Ownership

- The user who claims a name is its owner. In milestone 1 a site has exactly one
  owner, and ownership cannot be transferred.
- Only the owner can create deploys, read deploys, finalize deploys and delete
  the site.
- For every operation under `/sites/{site}`, a site that exists but is owned by
  someone else is reported as `404 site_not_found`, exactly as if it did not
  exist. The API does not reveal who owns a name or when it was deployed.
- An invalid name in the path of an operation under `/sites/{site}` is also
  `404 site_not_found`: such a site cannot exist.
- `GET /sites` lists only the caller's sites.

## Visibility in milestone 1

Every site is public in milestone 1: anyone who knows the URL can read its
files. The `visibility` field is part of the `Site` schema already and is always
`public` in milestone 1. The claim request accepts an optional `visibility`,
and in milestone 1 the only accepted value is `public`. Asking for `private` or
`signed-in` fails with `400 visibility_not_supported`, so nobody ends up with a
public site while believing it is private. Private and signed-in visibility
arrive in milestone 2, where `private` becomes the default for new sites.

## Deletion

`DELETE /sites/{site}` deletes a site owned by the caller and returns `204`.

1. The site stops being served at once: after the `204`, the edge answers
   `404` for it.
2. Any pending deploy of the site becomes `expired`, and its upload URLs stop
   working.
3. The site's files and staged uploads are removed. Removal MAY finish in the
   background, but the files MUST NOT be served after the `204`.
4. The name enters a **30-day cooldown**. During the cooldown only the previous
   owner can claim it again (a normal `POST /sites`). Anyone else gets
   `409 site_name_unavailable`. This keeps a deleted URL that people still
   visit from being taken over by someone else right away.
5. The site no longer counts toward the owner's site limit.
6. Deploy records of a deleted site are kept for the cooldown period for audit
   and are not reachable through the API.

Deleting a site that does not exist or is not the caller's returns
`404 site_not_found`.

## Site URL

The server computes each site's URL from its configuration:
`<scheme>://<name>.<apps-domain>[:<port>]/`, for example
`http://my-site.apps.localhost:8080/`. The `url` field in API responses is that
value and always ends with `/`.
