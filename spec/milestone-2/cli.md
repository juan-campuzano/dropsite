# CLI changes in milestone 2

The [milestone 1 CLI](../milestone-1/cli.md) still holds, with these changes
and additions. Global flags, output rules, exit codes and network rules are
unchanged.

New CLI-side error codes (for `--json`): `login_expired`, `login_denied`.

New environment variable: `DROPSITE_CREDENTIAL_STORE` = `auto` (default),
`keychain` or `file`.

## Credentials

- The token is stored in the OS keychain: service `dropsite`, account = the
  API URL. The config file keeps `apiUrl` and no token.
- `auto`: use the keychain if one is available; otherwise use the config file
  (mode `0600`, as in milestone 1) and print a warning to stderr once per
  login. `keychain`: fail with exit 1 if no keychain is available. `file`:
  always use the config file (for CI and containers).
- A token found in the config file from milestone 1 keeps working. On the next
  `login` it moves to the keychain when one is available, and the file copy
  is removed.
- `DROPSITE_TOKEN` still overrides any stored token.

## `dropsite login`

```
dropsite login [--api-url URL] [--with-token] [--no-browser]
```

1. API URL: as in milestone 1.
2. With `--with-token`: milestone 1 behavior (token from stdin, checked with
   `GET /me`).
3. Otherwise, the **device flow** (see
   [tokens-and-cli-login.md](tokens-and-cli-login.md#device-code-flow)):
   1. `POST /auth/device` with `clientName` = `dropsite CLI on <hostname>`.
   2. Print to stderr:
      `Open <verificationUriComplete> and check that it shows <userCode>.`
      If stdout is a terminal and `--no-browser` is not given, also open the
      URL in the default browser. This works without a terminal on stdin, so a
      coding agent can relay the URL to a person.
   3. Poll `POST /auth/device/token` every `interval` seconds (plus 5 seconds
      after each `slow_down`) until it ends.
   4. Approved: store the token, print `Logged in as <name> (<email>).` to
      stderr, and with `--json` print `{"user": {...}, "apiUrl": "..."}`.
      Exit 0.
   5. Denied: exit 1 with `login_denied`. Expired: exit 1 with
      `login_expired`. Nothing is stored in either case.
4. The token is never printed.

## `dropsite logout`

Revokes the stored token on the server (`DELETE /tokens/current`), then
removes it from the store and prints `Logged out.` If the server cannot be
reached or answers `401`, the token is still removed locally, a warning says
so, and the exit code is 0. A token from `DROPSITE_TOKEN` is not revoked.

## `dropsite whoami`

Prints `<name> <email>` on stdout (`GET /me`). With `--json`:
`{"user": {...}}`. Not logged in: exit 3.

## Visibility

### Claiming in `init` and `deploy`

`init` and `deploy` take `--visibility private|signed-in|public` and the
shorthand `--public`. They are used only when the command claims a new site.
Without them, new sites are `private`.

- For a site that already exists, the flags never change its visibility. If
  they differ from it, stderr warns and names `dropsite visibility`.
- After claiming or deploying a private site, stderr says:
  `<name> is private: only you and people you invite can open it.`

### `dropsite visibility`

```
dropsite visibility [private|signed-in|public] [--site NAME]
```

Site from `--site` or `dropsite.json`, as for `deploy`. Without a value,
prints the current visibility on stdout. With a value, sets it
(`PATCH /sites/{site}`) and prints the new value. With `--json`:
`{"site": {...}}`.

### `dropsite invite`, `uninvite`, `invites`

```
dropsite invite <email>... [--site NAME]
dropsite uninvite <email>... [--site NAME]
dropsite invites [--site NAME]
```

- `invite` adds each email (`POST /sites/{site}/invites`). If the site is not
  private, stderr notes that invites only matter for private sites.
- `uninvite` removes each email. An email that was not invited is reported on
  stderr and makes the exit code 1, after the others are processed.
- `invites` prints one email per line on stdout. With `--json`:
  `{"invites": [...]}`.
- Invalid emails: exit 2 before any request.

## `dropsite token`

```
dropsite token create --label LABEL
dropsite token list
dropsite token revoke <token-id>
```

- `create` prints the new personal access token on stdout, once, followed by
  a newline, and on stderr a reminder that it cannot be shown again. This is
  the only command that prints a token. With `--json`:
  `{"token": "ds_pat_...", "id": "...", "label": "..."}`.
- `list` prints a table `ID`, `KIND`, `LABEL`, `CREATED`, `LAST USED`
  (`GET /tokens`). With `--json`: `{"tokens": [...]}`.
- `revoke` revokes the token (`DELETE /tokens/{tokenId}`).

## `dropsite ls`

Adds a `VISIBILITY` column after `NAME`.

## `dropsite deploy`

The skip list of step 3 also skips `AGENTS.md` and `CLAUDE.md` at the root of
the deployed folder (as files the CLI or an agent wrote for the project, not
for visitors). Elsewhere in the tree they are deployed like any file.

## `dropsite init` for coding agents

`init` now also writes files that tell coding agents how to build on
dropsite:

| File                                      | Content                                                                                                                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.html` (only if missing)            | As in milestone 1, plus `<script src="/_ds/sdk.js"></script>` and a line showing the signed-in user's name with `dropsite.auth.user()`.                                                                   |
| `AGENTS.md`                               | What dropsite is, the folder layout, the commands to deploy and share, the SDK in a few lines, the limits, the rules (no backend, no secrets in documents, `/_ds/` is reserved), and links to the skills. |
| `.claude/skills/dropsite-deploy/SKILL.md` | Deploying, the site URL, visibility and invites.                                                                                                                                                          |
| `.claude/skills/dropsite-db/SKILL.md`     | Collections, documents, visibility `site` and `owner`, listing, merge-patch updates, limits and errors.                                                                                                   |
| `.claude/skills/dropsite-files/SKILL.md`  | `files.upload`, serving rules (which types display inline), limits.                                                                                                                                       |
| `.claude/skills/dropsite-auth/SKILL.md`   | `auth.user`, `signIn`, `signOut`, what each visibility means for users, consent.                                                                                                                          |

- Each `SKILL.md` starts with YAML front matter holding `name` and a one-line
  `description` of when to use it, so tools that load skills find them.
- The texts are bundled with the CLI, so they match the CLI's version. They
  mention the default limits and say the instance may set others.
- Existing files are never overwritten, with or without `--force`. A file
  that already exists is reported on stderr as kept. To refresh one, delete it
  and run `init` again.
- `--no-agents` skips `AGENTS.md` and the skills.
- `--json` lists every file written in `created`.

`.claude/` is a dot folder and `AGENTS.md` is on the skip list, so none of
these files is deployed.
