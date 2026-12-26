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

Open `.env` and set three values:

- `DROPSITE_UPLOAD_SECRET`: a random value of at least 32 bytes. Generate one
  with `openssl rand -hex 32`.
- `DROPSITE_AUTH_SECRET`: another random value of at least 32 bytes, different
  from the first. Sign-in sessions and site tokens are derived from it.
- `POSTGRES_PASSWORD`: any password. `change-me` is accepted on localhost and
  refused once the API is on a real domain.

Everything else has working defaults: anyone can sign up (`DROPSITE_SIGNUP`),
and only users you approve can publish sites (`DROPSITE_PUBLISHERS`).

## 3. Start dropsite

```sh
docker compose up -d
curl http://api.localhost:8080/healthz      # {"status":"ok"}
```

The first start builds the server image, which takes a minute or two.

## 4. Create your user

```sh
docker compose exec server dropsite-server users create --email you@example.com --name You
printf 'a-long-password\n' | docker compose exec -T server dropsite-server users set-password --email you@example.com
```

Users created this way have a verified email and may publish. People who sign
up at `http://api.localhost:8080/signup` may not publish until you run
`users allow-publish --email <their email>`.

## 5. Log in and deploy

```sh
dropsite login --api-url http://api.localhost:8080/v1
```

`login` prints a URL and a code. Open the URL, sign in with the password you
set, check that the page shows the same code, and approve. The CLI keeps the
token in your system's keychain (or in its config file, with a warning, when
there is none).

```sh
mkdir -p ~/my-site && echo '<h1>Hello from dropsite</h1>' > ~/my-site/index.html
dropsite deploy ~/my-site --site my-site
```

`deploy` prints `http://my-site.apps.localhost:8080/`. New sites are private:
open the URL, sign in, and only you (and people you invite) can see it.
Deploy with `--public` to claim a site anyone can open.

If the CLI says it cannot reach `api.localhost`, your system doesn't resolve
`*.localhost` names for command-line programs. Add this line to `/etc/hosts`:

```
127.0.0.1 api.localhost
```

Browsers and curl resolve `*.localhost` themselves, so sites work without it.

## Everyday commands

```sh
dropsite init my-other-site        # claims the name, writes dropsite.json, index.html, AGENTS.md and skills
dropsite deploy                    # deploys the folder dropsite.json points to
dropsite visibility public         # or private, signed-in
dropsite invite friend@example.com # who may open a private site
dropsite ls                        # your sites and their visibility
dropsite rm my-other-site --yes    # deletes a site
dropsite token create --label ci   # a token for scripts and CI (DROPSITE_TOKEN)
docker compose exec server dropsite-server users list
docker compose down                # stops everything, keeps the data
```

Pages use sign-in, data and files through the SDK
(`<script src="/_ds/sdk.js"></script>`); see
[examples/voting](../examples/voting) for a small app.

## Email

Without email, verification and password reset links can't be sent: verify
emails with `users verify-email` and set passwords with `users set-password`.
To send email, set `DROPSITE_SMTP_URL` and `DROPSITE_MAIL_FROM` in `.env`. For
development, the Compose file has a mail catcher:

```sh
docker compose --profile mail up -d   # Mailpit on http://127.0.0.1:8025
# in .env: DROPSITE_SMTP_URL=smtp://mailpit:1025 and DROPSITE_MAIL_FROM=dropsite@example.com
```

Sign-in with GitHub or Google needs `DROPSITE_GITHUB_CLIENT_ID` and
`DROPSITE_GITHUB_CLIENT_SECRET` (or the Google pair), with the callback
`<api origin>/auth/callback/github` (or `google`) registered at the provider.

## Upgrading from milestone 1

Pull, rebuild and start as usual (`docker compose up -d --build`) after adding
`DROPSITE_AUTH_SECRET` to `.env`. The server migrates the database on start:
existing users keep their ids and tokens, become verified publishers (set a
password with `users set-password` so they can sign in on the web), and every
existing site stays public.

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

Set `DROPSITE_SIGNUP=closed` if only people you create should have accounts.
Read [security.md](security.md) before you invite other people.

## Troubleshooting

| Symptom                                | What to check                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `server` keeps restarting              | `docker compose logs server`. A missing or short `DROPSITE_UPLOAD_SECRET` or `DROPSITE_AUTH_SECRET` is named there. |
| A private site keeps asking to sign in | Sign in with the email that was invited, verified. Invites only matter for private sites.                           |
| "Too many sign-in attempts"            | 10 failed sign-ins per 15 minutes per email and per network address. Wait, then try again.                          |
| `/healthz` answers `503`               | Postgres is not reachable: `docker compose ps postgres`.                                                            |
| A site shows "Not found"               | The deploy may not be finalized: `dropsite ls` shows `never` under DEPLOYED.                                        |
| `dropsite login` says `Invalid token.` | The token was revoked or mistyped. Create a new one.                                                                |
| Port 8080 is taken                     | Set `DROPSITE_HTTP_PORT` and the port in `DROPSITE_API_ORIGIN` to another port.                                     |

The reference for every setting is [spec/milestone-1/docker.md](../spec/milestone-1/docker.md)
and [spec/milestone-2/docker.md](../spec/milestone-2/docker.md).
