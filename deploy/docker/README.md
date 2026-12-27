# Self-host dropsite with Docker

The reference deployment: Caddy (edge and entry point), the dropsite server
and Postgres. It runs on a laptop with no DNS changes: the API is at
`http://api.localhost:8080` and each site at `http://<name>.apps.localhost:8080`.
The full description is in [spec/milestone-1/docker.md](../../spec/milestone-1/docker.md);
[docs/self-hosting.md](../../docs/self-hosting.md) is the step-by-step guide,
including how to build the CLI.

## First run

```sh
cd deploy/docker
cp .env.example .env
# Edit .env: set DROPSITE_UPLOAD_SECRET and DROPSITE_AUTH_SECRET (two different
# values from openssl rand -hex 32) and POSTGRES_PASSWORD.
docker compose up -d
docker compose exec server dropsite-server users create --email you@example.com --name You
docker compose exec server dropsite-server tokens create --email you@example.com --label laptop
dropsite login --api-url http://api.localhost:8080/v1   # paste the token
dropsite deploy ./my-site --site my-site
# → http://my-site.apps.localhost:8080/
```

`docker compose up` builds the server image from this repository the first
time. Browsers and curl send every `*.localhost` name to your machine; some
command-line tools need `127.0.0.1 api.localhost` in `/etc/hosts`.

## What runs

| Service    | Role                                                                                                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `caddy`    | Port 8080 on your machine. Serves sites from the `sites` volume (read-only) and proxies `api.localhost` to the server. It does not depend on the server, so sites stay up when the API is down. |
| `server`   | `dropsite-server`: the API, with storage in the `sites` volume and the registry in Postgres. Runs migrations on start.                                                                          |
| `postgres` | Users, tokens, sites, deploys and rate-limit counters, in the `pgdata` volume.                                                                                                                  |

Live updates for sites are served by `server` too, as a WebSocket on the API
host (`/v1/realtime`); Caddy passes it through. Subscriptions live in that one
process. `DROPSITE_REALTIME=off` turns them off.

Files: `Caddyfile` and `caddy-entrypoint.sh` (the edge rules),
`server.Dockerfile` (the server image), `compose.yaml`, `.env.example`.

## Operating

```sh
docker compose exec server dropsite-server users list
docker compose exec server dropsite-server tokens list --email you@example.com
docker compose exec server dropsite-server tokens revoke <token-id>
docker compose logs -f server
docker compose down            # keeps the volumes; `down -v` deletes all data
```

## Checking the setup

From the repository root, after `pnpm install` and with `.env` in place,
`sh deploy/docker/smoke-test.sh` starts the stack and checks the Docker
criteria: health within 60 seconds, a first deploy, a restart with data kept,
Postgres stopped, the server stopped, and the refusal to start without an
upload secret. CI runs it on every pull request.

## On a server

Point `api.<domain>` and `*.apps.<domain>` at the machine, set
`DROPSITE_API_ORIGIN=https://api.<domain>` and
`DROPSITE_APPS_DOMAIN=apps.<domain>`, use a real Postgres password, and give
Caddy a wildcard certificate (mounted files, or a Caddy build with your DNS
provider's plugin). Automatic wildcard certificates are out of scope for
milestone 1.
