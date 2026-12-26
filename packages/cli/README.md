# dropsite (CLI)

The `dropsite` command: a thin client of the dropsite API, designed so a
person or a coding agent can use it without reading docs. Behavior is
specified in [spec/milestone-1/cli.md](../../spec/milestone-1/cli.md) and the
milestone 2 changes in [spec/milestone-2/cli.md](../../spec/milestone-2/cli.md).

```sh
dropsite login --api-url http://api.localhost:8080/v1   # approve the code in a browser
echo "$TOKEN" | dropsite login --with-token --api-url http://api.localhost:8080/v1
dropsite whoami
dropsite init my-site            # claims the name (private), writes dropsite.json and index.html
dropsite deploy                  # prints http://my-site.apps.localhost:8080/
dropsite deploy ./dist --site my-site --public --json
dropsite visibility signed-in    # or private, public; no value prints it
dropsite invite ben@example.com  # who may open a private site
dropsite invites
dropsite uninvite ben@example.com
dropsite token create --label ci # prints a personal access token once
dropsite token list
dropsite ls
dropsite rm my-site --yes
dropsite logout                  # revokes the token on the server
```

- stdout carries only the result; progress, warnings and errors go to stderr.
- `--json` prints one JSON object on stdout, also for errors.
- Exit codes: 0 success, 1 failure, 2 usage, 3 not authenticated.
- `login` without `--with-token` uses the device flow: it prints a URL and a
  code on stderr (and opens the browser when stdout is a terminal), so a
  coding agent can relay the URL to a person. It works without a terminal.
- The token is kept in the OS keychain (macOS Keychain through `security`,
  the Secret Service through `secret-tool` on Linux, Credential Manager
  through Windows PowerShell). Without a keychain it goes to
  `dropsite/config.json` under `$XDG_CONFIG_HOME` (or `~/.config`, or
  `%APPDATA%` on Windows), with mode `0600`, and a warning says so.
  `DROPSITE_CREDENTIAL_STORE=file` always uses the file (CI, containers);
  `keychain` fails without a keychain. `DROPSITE_API_URL` and
  `DROPSITE_TOKEN` override the stored values.

`deploy` skips `.git/`, `node_modules/`, `dropsite.json`, `.DS_Store`,
`Thumbs.db`, dot-files (except `.well-known/` at the root), `AGENTS.md` and
`CLAUDE.md` at the root, and symbolic links. It uploads only what the site
doesn't already have, 8 files at a time, and switches the site in one step at
the end.

## Development

```sh
pnpm --filter dropsite test      # in-process tests against an in-memory API
pnpm --filter dropsite build     # compiles to dist/ (bin: dist/bin.js)
node --import tsx src/bin.ts ls  # run from source
```
