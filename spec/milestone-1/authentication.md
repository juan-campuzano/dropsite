# Authentication in milestone 1

Milestone 1 authenticates API callers with **personal access tokens** that the
operator creates. Browser sign-in, the CLI device-code flow and per-site tokens
come in milestone 2; access tokens remain afterwards for CI and scripts.

## Users

A user has an `id` (opaque, stable), a `name` and an `email`. In milestone 1 the
operator creates users with the server's admin command (see
[docker.md](docker.md)):

```sh
dropsite-server users create --email ana@example.com --name "Ana"
dropsite-server tokens create --email ana@example.com --label laptop
```

`tokens create` prints the new token once. It cannot be shown again.

## Tokens

- Format: `ds_pat_` followed by 43 base64url characters (32 random bytes from a
  cryptographically secure generator). The prefix makes leaked tokens easy to
  find with secret scanners.
- The server stores only the SHA-256 of the token, plus `id`, `userId`, `label`,
  `createdAt`, `lastUsedAt` and `revokedAt`.
- Tokens do not expire in milestone 1. The operator revokes them with
  `dropsite-server tokens revoke <token-id>`. A revoked token fails at once.
- A token acts as its user for every API operation. Scopes arrive with
  milestone 2.

## Requests

API requests send `Authorization: Bearer <token>`.

- A missing header, a malformed value, an unknown token or a revoked token all
  get `401 unauthenticated` with `WWW-Authenticate: Bearer`. The error does not
  say which of these it was.
- `GET /me` returns the token's user, so clients can check a token.
- The upload endpoint `PUT /uploads/{uploadToken}` does not take an
  `Authorization` header: the upload token in the URL is the credential.

## Handling rules

- The server MUST NOT log tokens, upload tokens or `Authorization` headers.
  Logs refer to tokens by id.
- The API MUST be served over HTTPS in any deployment reachable from outside
  the machine. The local Docker default (`*.localhost` over HTTP) is the only
  exception.
- Responses from the API carry `Cache-Control: no-store`.
