# Self-hosting dropsite with Docker

This guide takes you from a clean machine to a site online, in about ten
minutes. Everything runs locally: the API at `http://api.localhost:8080` and
each site at `http://<name>.apps.localhost:8080`. No DNS changes or
certificates are needed.

## What you need

- Docker with Compose (Docker Desktop, or Docker Engine 24+ with the compose
  plugin).
- Node.js 22+ and pnpm 10+ for the CLI. `corepack enable` installs pnpm.
- Git.

## 1. Get the code and build the CLI

```sh
git clone https://github.com/juan-campuzano/dropsite.git
cd dropsite
pnpm install
pnpm --filter dropsite build
alias dropsite="node $PWD/packages/cli/dist/bin.js"
```

The CLI is not published to npm yet, so the alias stands in for
`npm install -g dropsite`.

## 2. Configure

```sh
cd deploy/docker
cp .env.example .env
```

Open `.env` and set two values:

- `DROPSITE_UPLOAD_SECRET`: a random value of at least 32 bytes. Generate one
  with `openssl rand -hex 32`.
- `POSTGRES_PASSWORD`: any password. `change-me` is accepted on localhost and
  refused once the API is on a real domain.

Everything else has working defaults.

## 3. Start dropsite

```sh
docker compose up -d
curl http://api.localhost:8080/healthz      # {"status":"ok"}
```

The first start builds the server image, which takes a minute or two.

## 4. Create your user and token

```sh
docker compose exec server dropsite-server users create --email you@example.com --name You
docker compose exec server dropsite-server tokens create --email you@example.com --label laptop
```

The second command prints a token that starts with `ds_pat_`. It is shown once.

## 5. Log in and deploy

```sh
dropsite login --api-url http://api.localhost:8080/v1    # paste the token
mkdir -p ~/my-site && echo '<h1>Hello from dropsite</h1>' > ~/my-site/index.html
dropsite deploy ~/my-site --site my-site
```

`deploy` prints `http://my-site.apps.localhost:8080/`. Open it in your browser.

If the CLI says it cannot reach `api.localhost`, your system doesn't resolve
`*.localhost` names for command-line programs. Add this line to `/etc/hosts`:

```
127.0.0.1 api.localhost
```

Browsers and curl resolve `*.localhost` themselves, so sites work without it.

## Everyday commands

```sh
dropsite init my-other-site        # in a project folder: claims the name, writes dropsite.json
dropsite deploy                    # deploys the folder dropsite.json points to
dropsite ls                        # your sites
dropsite rm my-other-site --yes    # deletes a site
docker compose exec server dropsite-server tokens revoke <token-id>
docker compose down                # stops everything, keeps the data
```

## Running on a server

1. Point `api.<your-domain>` and `*.apps.<your-domain>` at the machine.
2. In `.env`, set `DROPSITE_API_ORIGIN=https://api.<your-domain>`,
   `DROPSITE_APPS_DOMAIN=apps.<your-domain>` and a real `POSTGRES_PASSWORD`.
3. Serve HTTPS. The Caddyfile serves plain HTTP; change its site address
   `http://{$DROPSITE_LISTEN::80}` to `:443`, add a `tls <cert> <key>` line
   with a certificate that covers `api.<your-domain>` and
   `*.apps.<your-domain>` (mounted into the `caddy` container), and publish
   port 443 in `compose.yaml`. Automatic wildcard certificates are not part of
   milestone 1.

Every site is public in milestone 1. Read [security.md](security.md) before
you give tokens to other people.

## Troubleshooting

| Symptom                                | What to check                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `server` keeps restarting              | `docker compose logs server`. A missing or short `DROPSITE_UPLOAD_SECRET` is named there. |
| `/healthz` answers `503`               | Postgres is not reachable: `docker compose ps postgres`.                                  |
| A site shows "Not found"               | The deploy may not be finalized: `dropsite ls` shows `never` under DEPLOYED.              |
| `dropsite login` says `Invalid token.` | The token was revoked or mistyped. Create a new one.                                      |
| Port 8080 is taken                     | Set `DROPSITE_HTTP_PORT` and the port in `DROPSITE_API_ORIGIN` to another port.           |

The reference for every setting is [spec/milestone-1/docker.md](../spec/milestone-1/docker.md).
