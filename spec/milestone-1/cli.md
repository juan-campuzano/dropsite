# CLI

The `dropsite` CLI (npm package `dropsite`, binary `dropsite`) is a thin client
of the HTTP API. It is designed so a coding agent can use it without reading
documentation: few commands, predictable output, `--json` everywhere, and no
interactive prompts when stdin is not a terminal.

Milestone 1 commands: `login`, `logout`, `init`, `deploy`, `ls`, `rm`.

## Global behavior

### Flags and environment

| Flag            | Environment        | Meaning                                                  |
| --------------- | ------------------ | -------------------------------------------------------- |
| `--api-url URL` | `DROPSITE_API_URL` | API base URL, ending in `/v1`. Overrides the stored one. |
|                 | `DROPSITE_TOKEN`   | Access token. Overrides the stored one.                  |
| `--json`        |                    | Print one JSON object on stdout instead of text.         |
| `--help`, `-h`  |                    | Help for the CLI or a command; exit 0.                   |
| `--version`     |                    | Print the CLI version; exit 0.                           |
|                 | `NO_COLOR`         | Disable colors.                                          |

A flag wins over the environment, which wins over the stored configuration.

### Output

- **stdout** carries the result only: the URL for `deploy`, the table for
  `ls`, or the JSON object with `--json`. Scripts can capture it.
- **stderr** carries progress, warnings and errors.
- With `--json`, errors are also printed to stdout as
  `{"error": {"code": "...", "message": "..."}}`, using the API's error codes
  where the error came from the API, and the CLI codes below otherwise.

### Exit codes

| Code | Meaning                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------- |
| 0    | Success.                                                                                                             |
| 1    | Failure: an API error, a network error after retries, or a local I/O error.                                          |
| 2    | Usage error: unknown command or flag, missing argument, invalid site name, a confirmation required but not possible. |
| 3    | Not authenticated: no token, or the API answered `401`.                                                              |

CLI-side error codes (for `--json`): `usage`, `not_logged_in`, `no_site`,
`folder_not_found`, `nothing_to_deploy`, `network_error`, `io_error`.

### Network

- Requests time out after 30 seconds without progress.
- Network errors and `5xx` answers are retried up to 3 times with exponential
  backoff (0.5 s, 1 s, 2 s). `429` is retried after `Retry-After` when it is at
  most 60 seconds; otherwise the CLI fails with the API's error.
- `4xx` answers other than `429` are not retried.

## Stored configuration

The CLI stores its configuration in `dropsite/config.json` under the user
config directory: `$XDG_CONFIG_HOME` or `~/.config` on Linux and macOS,
`%APPDATA%` on Windows.

```json
{ "apiUrl": "http://api.localhost:8080/v1", "token": "ds_pat_..." }
```

The file is created with mode `0600` (owner read and write only) on systems
that support it. Milestone 2 moves the token to the OS keychain.

## Project file: `dropsite.json`

A folder can carry a `dropsite.json` that says which site it deploys to:

```json
{ "site": "my-site", "dir": "dist" }
```

- `site` (required): the site name.
- `dir` (optional): the folder to deploy, relative to `dropsite.json`.
  Defaults to the folder that contains `dropsite.json`.

## `dropsite login`

```
dropsite login [--api-url URL] [--with-token]
```

1. Determines the API URL: `--api-url`, then `DROPSITE_API_URL`, then the stored
   one. If none and stdin is a terminal, prompts for it. If none and stdin is
   not a terminal: exit 2.
2. Reads the token: with `--with-token`, from stdin (first line, trimmed);
   otherwise, if stdin is a terminal, with a hidden prompt; otherwise exit 2.
3. Calls `GET /me`. On `401`: prints `Invalid token.` and exits 3 without
   saving anything.
4. Saves `apiUrl` and `token` to the configuration file and prints
   `Logged in as <name> (<email>).` to stderr. With `--json`:
   `{"user": {...}, "apiUrl": "..."}`.

The token is never echoed or printed.

## `dropsite logout`

```
dropsite logout
```

Removes the token from the configuration file (the API URL stays) and prints
`Logged out.` Exits 0 even if there was no token. It does not revoke the token
on the server.

## `dropsite init`

```
dropsite init [name] [--force]
```

Prepares the current folder as a dropsite project.

1. Name: the argument; otherwise, if stdin is a terminal, a prompt that offers
   the current folder's name lowercased with invalid characters replaced by
   hyphens; otherwise exit 2. An invalid name: exit 2 with the rules in the
   message.
2. If `dropsite.json` exists with a different `site` and `--force` is not given:
   exit 2 without changing anything.
3. Claims the name with `POST /sites` (an existing site of the caller is fine).
   API errors such as `site_name_taken` exit 1 with the API's message.
4. Writes `dropsite.json` with `{"site": "<name>"}`.
5. If the folder has no `index.html`, writes a minimal one (a title with the
   site name and one paragraph). It never overwrites an existing file.
6. Prints the site URL on stdout and the next step (`dropsite deploy`) on
   stderr. With `--json`: `{"site": {...}, "created": ["dropsite.json", ...]}`.

Skills and `AGENTS.md` are added to `init` in milestone 2.

## `dropsite deploy`

```
dropsite deploy [folder] [--site NAME]
```

1. **Folder.** The argument if given. Otherwise the `dir` of the nearest
   `dropsite.json` found in the current folder, or the folder that holds it.
   Otherwise the current folder. A missing folder: exit 1 with
   `folder_not_found`.
2. **Site.** `--site` if given; otherwise `site` from the nearest
   `dropsite.json` (searched from the folder being deployed, then from the
   current folder, walking up to the file system root). If none: exit 2 with
   `no_site` and a hint to pass `--site` or run `dropsite init`.
3. **Collect files.** Walk the folder recursively:
   - Skip `.git/`, `node_modules/`, `dropsite.json`, `.DS_Store`,
     `Thumbs.db`, and every file or folder whose name starts with a dot, except
     the `.well-known/` folder at the root.
   - Skip symbolic links, with a warning per link.
   - Use `/` as the separator in paths on every operating system. A file whose
     path is not valid under the server's path rules is an error (exit 2) that
     names the file.
   - If no files remain: exit 1 with `nothing_to_deploy`.
   - If the set has no root `index.html`, print a warning and continue.
4. **Check limits locally** (file size, count, total) using the defaults, and
   fail early with the same error codes the server would use. The server stays
   the authority: an operator may configure other limits.
5. **Claim.** If the site is not claimed yet, claim it (`POST /sites`). If it is
   owned by someone else: exit 1 with `site_name_taken`.
6. **Create the deploy** with the manifest (SHA-256 of each file, streaming).
7. **Upload** every requested blob, up to 8 at a time, with the retry rules
   above. Progress on stderr, for example `Uploading 3 of 120 files (2.1 MB)`.
8. **Finalize.** If finalize answers `409 deploy_incomplete`, upload the missing
   blobs once more if they can be matched to local files, then finalize again;
   otherwise fail.
9. **Print** the site URL on stdout. With `--json`:

   ```json
   {
     "site": "my-site",
     "url": "http://my-site.apps.localhost:8080/",
     "deployId": "dep_01JH2K8V5XQ3",
     "files": 120,
     "uploaded": 3,
     "bytesUploaded": 2201043
   }
   ```

If a file changes on disk between hashing and uploading, the server rejects the
upload with `hash_mismatch` and the CLI fails with a message telling the user to
run the deploy again. It does not retry with the new content, because the
manifest would no longer describe what was uploaded.

## `dropsite ls`

```
dropsite ls
```

Lists the caller's sites (`GET /sites`), sorted by name. Text output is a table
with columns `NAME`, `URL` and `DEPLOYED` (the last deploy time, or `never`).
With no sites it prints nothing on stdout and `No sites yet.` on stderr. With
`--json`: `{"sites": [...]}` using the API's `Site` objects.

## `dropsite rm`

```
dropsite rm <name> [--yes]
```

Deletes a site (`DELETE /sites/{name}`).

- Without `--yes` and with a terminal: asks the user to type the site name to
  confirm. Anything else cancels with exit 1 and nothing deleted.
- Without `--yes` and without a terminal: exit 2 and nothing deleted.
- On success prints `Deleted <name>.` to stderr. With `--json`:
  `{"deleted": "<name>"}`.
- `site_not_found` from the API: exit 1.
