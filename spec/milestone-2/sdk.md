# Browser SDK

The SDK is how a site's pages use `auth`, `db` and `files`. It is a thin client
of the API: everything it does can be done with `fetch` and the routes in
this spec.

## Loading

```html
<script src="/_ds/sdk.js"></script>
<script type="module">
  const user = await dropsite.auth.user();
</script>
```

- `/_ds/sdk.js` is served on every site origin (see
  [site-sign-in.md](site-sign-in.md#platform-routes-on-a-site)) with
  `Content-Type: text/javascript; charset=utf-8`,
  `Cache-Control: public, max-age=300` and an `ETag`. It is a classic script
  that defines `window.dropsite` and needs no build step.
- The same API is published in the repository as the ES module package
  `@dropsite/sdk` for sites that use a bundler. Publishing it to npm is not
  part of milestone 2.
- The SDK works only on a site origin: it finds its site and the API from
  `/_ds/session`. It needs no configuration.

## Session handling

- The first call that needs the session fetches `GET /_ds/session`
  (same origin, credentials included) and keeps the answer.
- The site token is reused until 60 seconds before `expiresAt`, then the
  session is fetched again. Concurrent calls share one fetch.
- An API answer of `401 unauthenticated` with a token makes the SDK fetch the
  session once and retry once. If there is still no token, the call fails
  with `unauthenticated`.
- Requests without a token are sent without `Authorization`, so anonymous
  reads of public sites work.

## API

All methods return promises. Failures reject with a `DropsiteError`.

### `auth`

| Member                       | Behavior                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| `auth.user()`                | The signed-in `User` (`id`, `name`, `email`, `image`) or `null`.                           |
| `auth.signIn({ returnTo? })` | Navigates to `/_ds/login?return=<returnTo or the current path and query>`. Never resolves. |
| `auth.signOut()`             | `POST /_ds/logout`, forgets the session, resolves. Does not navigate.                      |

### `db`

`db.collection(name)` returns a collection handle. An invalid name throws a
`DropsiteError` with code `invalid_collection_name` at once, without a
request.

| Member                                      | Request                     | Resolves to                                    |
| ------------------------------------------- | --------------------------- | ---------------------------------------------- |
| `create(data, { visibility? })`             | `POST .../documents`        | `Document`                                     |
| `get(id)`                                   | `GET .../documents/{id}`    | `Document`, or `null` for `document_not_found` |
| `list({ limit?, cursor?, order?, owner? })` | `GET .../documents`         | `{ documents, nextCursor }`                    |
| `update(id, patch)`                         | `PATCH .../documents/{id}`  | `Document`                                     |
| `delete(id)`                                | `DELETE .../documents/{id}` | `undefined`                                    |

`owner` accepts `"me"`. `Document` has the fields in [data.md](data.md#model),
with `createdAt` and `updatedAt` as strings.

### `files`

| Member                                    | Behavior                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `files.upload(file, { name? })`           | `file` is a `Blob` or `File`. Checks the size against `limits.maxUploadBytes` (`file_too_large` without a request), computes the SHA-256 with Web Crypto, creates, uploads and completes. Resolves to the ready `File` with its `url`. `name` defaults to `file.name`, or `upload` for a plain `Blob`. `contentType` is `file.type` or `application/octet-stream`. |
| `files.get(id)`                           | `File`, or `null` for `file_not_found`.                                                                                                                                                                                                                                                                                                                            |
| `files.list({ limit?, cursor?, owner? })` | `{ files, nextCursor }`                                                                                                                                                                                                                                                                                                                                            |
| `files.delete(id)`                        | `undefined`                                                                                                                                                                                                                                                                                                                                                        |

### Errors

`DropsiteError` extends `Error` with:

| Property     | Meaning                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `code`       | The API's error code, or one of the SDK's: `network_error`, `unauthenticated`, `invalid_collection_name`, `file_too_large`. |
| `status`     | The HTTP status, or `0` when there was no response.                                                                         |
| `message`    | The API's message, or the SDK's.                                                                                            |
| `details`    | The API's `details`, when present.                                                                                          |
| `requestId`  | The API's request id, when present.                                                                                         |
| `retryAfter` | Seconds from `Retry-After` on `429`, when present.                                                                          |

### Retries

`GET` requests and the session fetch are retried up to 2 times on network
errors and `5xx` answers (after 0.5 s and 1 s). Writes are never retried, so
a create is never applied twice. `429` is not retried: it rejects with
`retryAfter`.

## Types

`@dropsite/sdk` ships TypeScript types for every member above. Document
`data` is generic: `db.collection<Vote>("votes")`.

Out of scope for milestone 2: `subscribe` and `realtime` (milestone 4),
`ai` (milestone 4), upload progress events, offline caching.
