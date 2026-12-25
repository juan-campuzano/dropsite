# Tokens and CLI login

## Token kinds

| Kind     | Prefix     | Who gets it                                             | Acts as                                          | Lifetime                                     | Stored by the server |
| -------- | ---------- | ------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------- | -------------------- |
| Personal | `ds_pat_`  | Created by the operator or by the user (`POST /tokens`) | Its user, on every `/v1` operation               | No expiry; revocable                         | SHA-256 only         |
| CLI      | `ds_cli_`  | The CLI, at the end of the device flow                  | Its user, on every `/v1` operation               | Expires after 90 days without use; revocable | SHA-256 only         |
| Site     | `ds_site_` | The SDK, from `/_ds/session`                            | One user on one site's data and files operations | 15 minutes                                   | Nothing (signed)     |

Personal and CLI tokens are **account tokens**. Both are `<prefix>` followed by
43 base64url characters (32 random bytes), as in milestone 1. A site token is
`ds_site_` followed by a base64url payload, a `.`, and a base64url HMAC-SHA256
signature; its format is opaque to clients (see
[site-sign-in.md](site-sign-in.md#site-tokens)).

Account tokens may call every operation, including the data and files
operations of sites the user **owns**. They are refused on data and files
operations of other users' sites with `403 token_not_allowed`.

Site tokens may call only:

- `GET /me`,
- the data operations under `/sites/{site}/collections/` and the files
  operations under `/sites/{site}/files`, for the site the token was issued
  for.

Any other operation with a site token answers `403 token_not_allowed`. A site
token used on another site's path answers `404 site_not_found`.

An expired, malformed, badly signed or revoked token answers
`401 unauthenticated`, exactly as in milestone 1.

CLI tokens record `lastUsedAt` like personal tokens. A CLI token not used for
90 days (`DROPSITE_CLI_TOKEN_IDLE_DAYS`) stops working, as if revoked.

## Managing account tokens

| Operation                  | Effect                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /tokens`              | The caller's unrevoked account tokens: `id`, `kind`, `label`, `createdAt`, `lastUsedAt`, `expiresAt`. Never the token. |
| `POST /tokens` `{"label"}` | Creates a personal access token and returns it once, as `token`. `label` is required, 1 to 100 characters.             |
| `DELETE /tokens/{tokenId}` | Revokes one of the caller's tokens. `204`. Another user's token, or an unknown id: `404 token_not_found`.              |
| `DELETE /tokens/current`   | Revokes the token that authenticated the request. `204`. Used by `dropsite logout`.                                    |

A user can hold at most 50 unrevoked account tokens; `POST /tokens` and the
device flow answer `403 token_limit_reached` beyond that. The operator's
`tokens create` is not limited.

Revoking takes effect on the next request.

## Device-code flow

`dropsite login` uses the OAuth 2.0 device authorization grant
([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)), adapted to dropsite's
JSON API. Neither endpoint takes an `Authorization` header.

### 1. Start: `POST /auth/device`

Request body: `{}`, or `{"clientName": "dropsite CLI on ana-laptop"}` with a
name of 1 to 100 characters that the approval page shows.

Response `200`:

```json
{
  "deviceCode": "dc_3fT0...",
  "userCode": "BCDF-GHJK",
  "verificationUri": "http://api.localhost:8080/device",
  "verificationUriComplete": "http://api.localhost:8080/device?code=BCDF-GHJK",
  "expiresIn": 600,
  "interval": 5
}
```

- `deviceCode`: secret, at least 32 random bytes, stored only as a hash.
- `userCode`: 8 characters from `BCDFGHJKLMNPQRSTVWXZ` (no vowels, no
  look-alikes), shown as `XXXX-XXXX`. Matching on the approval page ignores
  case, spaces and hyphens.
- The code pair expires after 10 minutes and can be used once.
- Limited to 10 requests per hour per client IP (`429 rate_limited`).

### 2. Approve: `GET /device` on the API host

The user opens `verificationUri` (the CLI opens a browser when it can). The
page requires a platform session, asks for the user code if the URL does not
carry it, and then shows the `clientName` and the time of the request with
**Approve** and **Deny** buttons.

- Approve: the code pair is bound to the user and the page says the user can
  return to the terminal.
- Deny: the code pair is denied.
- An unknown, used or expired user code shows an error and changes nothing.
  After 5 wrong codes in a row from one session, the page waits 1 minute.

### 3. Poll: `POST /auth/device/token`

Request body: `{"deviceCode": "dc_..."}`. Answers:

| Situation                                                 | Answer                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Not approved yet                                          | `400 authorization_pending`                                                                      |
| Polled sooner than `interval` seconds after the last poll | `400 slow_down`. The client adds 5 seconds to its interval.                                      |
| Denied                                                    | `400 access_denied`                                                                              |
| Expired                                                   | `400 expired_token`                                                                              |
| Unknown, or already exchanged                             | `400 invalid_device_code`                                                                        |
| User already holds 50 account tokens                      | `403 token_limit_reached`                                                                        |
| Approved                                                  | `200` with `{"token": "ds_cli_...", "tokenId": "...", "user": {...}}`. The code pair is used up. |

The CLI token's label is the `clientName`, or `dropsite CLI` when none was
given.

## Storing CLI credentials

See [cli.md](cli.md#login). In short: the CLI keeps the token in the OS
keychain (macOS Keychain, Windows Credential Manager, the Secret Service on
Linux) and falls back to the milestone 1 config file, mode `0600`, only when
no keychain is available or `DROPSITE_CREDENTIAL_STORE=file` is set.
