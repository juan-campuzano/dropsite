# packages/server-node

`dropsite-server` for Node.js: the API from `@dropsite/server` wired to the
Postgres registry and the file-system storage, plus the operator's admin
commands. The Docker image runs
this package.

```sh
export DATABASE_URL=postgres://postgres@localhost:5432/dropsite
export DROPSITE_UPLOAD_SECRET="$(openssl rand -base64 48)"
export DROPSITE_AUTH_SECRET="$(openssl rand -base64 48)"

pnpm --filter @dropsite/server-node start                      # serve (default)
pnpm --filter @dropsite/server-node start users create --email ana@example.com --name Ana
pnpm --filter @dropsite/server-node start tokens create --email ana@example.com --label laptop
```

| Command                               | Effect                                                |
| ------------------------------------- | ----------------------------------------------------- |
| `serve`                               | Runs migrations, then serves the API on `PORT` (3000) |
| `users create --email E --name N`     | Creates a user. Prints the user id.                   |
| `users list`                          | Lists users.                                          |
| `tokens create --email E [--label L]` | Creates an access token and prints it once.           |
| `tokens list --email E`               | Lists token ids, labels and dates (never the token).  |
| `tokens revoke <token-id>`            | Revokes a token.                                      |

Admin commands need only `DATABASE_URL`. `serve` also needs
`DROPSITE_UPLOAD_SECRET` and `DROPSITE_AUTH_SECRET` and refuses to start without them. Site files live in
`DROPSITE_SITES_DIR` (default `/srv/sites`), the folder the edge serves. Exit codes: 0
success, 1 failure, 2 usage error.
