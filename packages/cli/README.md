# dropsite (CLI)

The `dropsite` command: a thin client of the dropsite API, designed so a
person or a coding agent can use it without reading docs. Behavior is
specified in [spec/milestone-1/cli.md](../../spec/milestone-1/cli.md).

```sh
dropsite login --api-url http://api.localhost:8080/v1   # paste the token
echo "$TOKEN" | dropsite login --with-token --api-url http://api.localhost:8080/v1
dropsite init my-site            # claims the name, writes dropsite.json and index.html
dropsite deploy                  # prints http://my-site.apps.localhost:8080/
dropsite deploy ./dist --site my-site --json
dropsite ls
dropsite rm my-site --yes
dropsite logout
```

- stdout carries only the result; progress, warnings and errors go to stderr.
- `--json` prints one JSON object on stdout, also for errors.
- Exit codes: 0 success, 1 failure, 2 usage, 3 not authenticated.
- The configuration lives in `dropsite/config.json` under `$XDG_CONFIG_HOME`
  (or `~/.config`, or `%APPDATA%` on Windows), with mode `0600`.
  `DROPSITE_API_URL` and `DROPSITE_TOKEN` override it.

`deploy` skips `.git/`, `node_modules/`, `dropsite.json`, `.DS_Store`,
`Thumbs.db`, dot-files (except `.well-known/` at the root) and symbolic
links. It uploads only what the site doesn't already have, 8 files at a time,
and switches the site in one step at the end.

## Development

```sh
pnpm --filter dropsite test      # in-process tests against an in-memory API
pnpm --filter dropsite build     # compiles to dist/ (bin: dist/bin.js)
node --import tsx src/bin.ts ls  # run from source
```
