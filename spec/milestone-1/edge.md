# Edge serving rules

These rules say how a request to `<name>.<apps-domain>` is answered. They hold
for every edge implementation: Caddy in the Docker setup, and the CloudFront
Function in milestone 3. The conformance suite tests them over HTTP, so it does
not matter how an edge implements them.

Site files are served without going through the API server. The API being down
MUST NOT take sites down.

## 1. Host to site

1. The host is compared case-insensitively and any port is ignored.
2. The host MUST have the form `<label>.<apps-domain>` with exactly one label in
   front of the apps domain. `a.b.<apps-domain>` is not a site.
3. If the label is not a valid site name (see
   [naming-and-ownership.md](naming-and-ownership.md)), is reserved, is not
   claimed, or has no live deploy, the answer is the **platform 404** (below).

## 2. Methods

Only `GET` and `HEAD` are served. Any other method gets `405` with
`Allow: GET, HEAD`. `HEAD` answers with the same status and headers as `GET`
and no body.

## 3. Path to file

Given the request path, with the query string set aside:

1. Percent-decode the path once. If the decoded path contains a `..` or `.`
   segment, a backslash, a NUL, or is not valid UTF-8, answer the platform 404.
   The edge never reads outside the site's live files.
2. If the path starts with `/_ds/`, answer the platform 404. The prefix is
   reserved for platform routes added in milestone 2.
3. If the path ends with `/` (including `/` itself), look for
   `<path>index.html`.
4. Otherwise look for the exact file `<path>`.
   - If it exists, serve it.
   - If it does not exist but `<path>/index.html` does, answer `308` with
     `Location: <path>/` plus the original query string.
5. If nothing matched, answer **not found**: if the site has a `404.html` at its
   root, serve it with status `404`; otherwise serve the platform 404.

There are no directory listings, no clean URLs (`/about` does not serve
`about.html`) and no single-page-app fallback in milestone 1.

## 4. Response headers

Every response from the edge, including errors and redirects, carries:

| Header                   | Value                             |
| ------------------------ | --------------------------------- |
| `X-Content-Type-Options` | `nosniff`                         |
| `Referrer-Policy`        | `strict-origin-when-cross-origin` |

Successful file responses also carry:

- `Content-Type` from the file extension, using at least this table (matched
  case-insensitively); anything else is `application/octet-stream`:

  | Extension       | Content-Type                     |
  | --------------- | -------------------------------- |
  | `.html`, `.htm` | `text/html; charset=utf-8`       |
  | `.css`          | `text/css; charset=utf-8`        |
  | `.js`, `.mjs`   | `text/javascript; charset=utf-8` |
  | `.json`, `.map` | `application/json`               |
  | `.txt`          | `text/plain; charset=utf-8`      |
  | `.xml`          | `application/xml`                |
  | `.svg`          | `image/svg+xml`                  |
  | `.png`          | `image/png`                      |
  | `.jpg`, `.jpeg` | `image/jpeg`                     |
  | `.gif`          | `image/gif`                      |
  | `.webp`         | `image/webp`                     |
  | `.avif`         | `image/avif`                     |
  | `.ico`          | `image/x-icon`                   |
  | `.woff2`        | `font/woff2`                     |
  | `.wasm`         | `application/wasm`               |
  | `.pdf`          | `application/pdf`                |
  | `.mp4`          | `video/mp4`                      |
  | `.webm`         | `video/webm`                     |

- `ETag`, and `304 Not Modified` for a matching `If-None-Match`.
- `Cache-Control: no-cache` for HTML files, so a new deploy shows up on the
  next page load. Other files: `Cache-Control: public, max-age=60`. Longer
  caching for fingerprinted assets is left to a later milestone.

When the site is served over HTTPS, responses also carry
`Strict-Transport-Security: max-age=31536000`.

The edge MUST NOT set cookies in milestone 1.

## 5. Platform 404

The platform 404 has status `404`, `Content-Type: text/html; charset=utf-8`,
`Cache-Control: no-cache`, and a short body that does not reveal whether the
name is reserved, claimed, deleted or never deployed. All four cases look the
same.

## 6. Freshness

- With `storage-fs`, a request that starts after finalize returned is answered
  from the new version.
- After `DELETE /sites/{site}` returns, requests to the site get the platform 404.
- Edges with caches document their consistency window (milestone 3).
