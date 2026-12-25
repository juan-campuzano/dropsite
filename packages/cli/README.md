# dropsite (CLI)

The `dropsite` command: a thin client of the dropsite API, designed so a
person or a coding agent can use it without reading docs. Behavior is
specified in [spec/milestone-1/cli.md](../../spec/milestone-1/cli.md).

```sh
dropsite login --api-url http://api.localhost:8080/v1   # paste the token
echo "$TOKEN" | dropsite login --with-token --api-url http://api.localhost:8080/v1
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

`init` and `deploy` arrive with issue #11.

## Development

```sh
pnpm --filter dropsite test      # in-process tests against an in-memory API
pnpm --filter dropsite build     # compiles to dist/ (bin: dist/bin.js)
node --import tsx src/bin.ts ls  # run from source
```
