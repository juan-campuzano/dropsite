# Reference Docker deployment

The Docker setup in `deploy/docker/` is the reference deployment for milestone
1 and the one the conformance suite runs against in CI.

## Services

| Service    | Image                                                            | Role                                                                                                                             |
| ---------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `caddy`    | `caddy:2`                                                        | Single entry point. Serves site files from the shared volume following [edge.md](edge.md), and proxies the API host to `server`. |
| `server`   | built from `packages/server` (`Dockerfile` added in milestone 1) | The dropsite API with `storage-fs` and `db-postgres`. Runs database migrations on start.                                         |
| `postgres` | `postgres:17`                                                    | Registry: users, tokens, sites, deploys, rate-limit counters.                                                                    |

Volumes: `sites` (mounted read-write in `server` and read-only in `caddy`) and
`pgdata`.

Layout of the `sites` volume, owned by `storage-fs`:

```
/srv/sites/
  <name>/
    current -> versions/<deployId>      # symbolic link, swapped atomically
    versions/<deployId>/<path...>       # the live file tree
    staging/<deployId>/<hash>           # uploads of a pending deploy
    blobs/<hash>                        # content-addressed store, hard-linked into versions
```

Caddy serves `/srv/sites/<name>/current/`. A site with no `current` link
(claimed but never deployed) and a missing folder both lead to the platform 404. The layout is an implementation detail of `storage-fs`; only the edge
rules are part of the contract.

## Configuration

Settings are environment variables of `server` (and, for the domains, of
`caddy`). `deploy/docker/.env.example` lists them. Compose passes the
Postgres password to the server as `PGPASSWORD` beside a `DATABASE_URL`
without one, so any characters work in it.

| Variable                  | Default                                          | Meaning                                                                            |
| ------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `DROPSITE_API_ORIGIN`     | `http://api.localhost:8080`                      | Public origin of the API. The base URL adds `/v1`.                                 |
| `DROPSITE_APPS_DOMAIN`    | `apps.localhost`                                 | Sites are served at `<name>.<apps-domain>`, with the API origin's scheme and port. |
| `DATABASE_URL`            | points at the `postgres` service                 | Postgres connection string.                                                        |
| `DROPSITE_UPLOAD_SECRET`  | none, required                                   | At least 32 bytes, used to sign upload tokens.                                     |
| `DROPSITE_RESERVED_NAMES` | empty                                            | Extra reserved names, comma-separated.                                             |
| `DROPSITE_HTTP_PORT`      | `8080`                                           | Port Caddy publishes on the host. Keep it equal to the API origin's port.          |
| `DROPSITE_SITES_DIR`      | `/srv/sites`                                     | Folder of the `sites` volume, in `server` and `caddy`.                             |
| `PORT`                    | `3000`                                           | Port the server listens on inside its container.                                   |
| Limit settings            | see [limits-and-errors.md](limits-and-errors.md) |                                                                                    |

The server refuses to start, with a clear message, if `DROPSITE_UPLOAD_SECRET`
is missing or too short, or if the Postgres password is still the placeholder
`change-me` while `DROPSITE_API_ORIGIN` is not on `localhost`.

Browsers and curl resolve every `*.localhost` name to the loopback address, so
the defaults work on a laptop without DNS changes or certificates.

For a server on the internet, the operator points `api.<domain>` and
`*.apps.<domain>` at the machine and gives Caddy a wildcard certificate
(mounted files, or a Caddy build with their DNS provider's plugin). Automatic
wildcard certificates are out of scope for milestone 1.

## Health

`GET /healthz` on the API origin (outside `/v1`, no authentication) answers
`200 {"status": "ok"}` when the server can reach Postgres and the sites volume,
and `503 {"status": "unavailable"}` otherwise. Compose uses it as the `server`
health check.

## Admin commands

Run inside the `server` container, for example
`docker compose exec server dropsite-server users create ...`:

| Command                               | Effect                                               |
| ------------------------------------- | ---------------------------------------------------- |
| `users create --email E --name N`     | Creates a user. Prints the user id.                  |
| `users list`                          | Lists users.                                         |
| `tokens create --email E [--label L]` | Creates an access token and prints it once.          |
| `tokens list --email E`               | Lists token ids, labels and dates (never the token). |
| `tokens revoke <token-id>`            | Revokes a token.                                     |

## First run

```sh
cd deploy/docker
cp .env.example .env            # then set DROPSITE_UPLOAD_SECRET and POSTGRES_PASSWORD
docker compose up -d
docker compose exec server dropsite-server users create --email you@example.com --name You
docker compose exec server dropsite-server tokens create --email you@example.com --label laptop
dropsite login --api-url http://api.localhost:8080/v1   # paste the token
dropsite deploy ./my-site --site my-site
# → http://my-site.apps.localhost:8080/
```
