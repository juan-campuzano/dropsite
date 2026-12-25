# Docker deployment changes in milestone 2

The [milestone 1 Docker setup](../milestone-1/docker.md) stays the reference
deployment. Milestone 2 adds sign-in, the data store and files to it without
new services, plus an optional mail catcher for development and CI.

## Services

| Service    | Change                                                                                                                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `caddy`    | Passes `/_ds/` routes to `server`. For non-public sites, asks `server` with `forward_auth` on its internal port before serving files.                                                                                |
| `server`   | Also runs `auth-better-auth` (sign-in, users, sessions) and the documents and files store. Listens on `PORT` (public API, proxied by Caddy) and `DROPSITE_INTERNAL_PORT` (edge checks, only on the Compose network). |
| `postgres` | Also holds the auth tables and the data tables, with row-level security on the data tables.                                                                                                                          |
| `mailpit`  | New, optional, Compose profile `mail`. Catches email for development and the conformance run. Never for production.                                                                                                  |

## Sites volume

`storage-fs` adds to each site folder:

```
/srv/sites/<name>/
  public                 # empty marker file, present only while the site is public
  files/<fileId>         # user files, outside versions/ so deploys never touch them
  files-staging/<fileId> # uploads of pending user files
```

`setVisibility` creates or removes the `public` marker with an atomic rename,
before the API answers. Caddy serves a site straight from disk when the marker
exists; otherwise it runs `forward_auth`. The layout stays an implementation
detail of `storage-fs`.

## New settings

| Variable                                                     | Default                                          | Meaning                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `DROPSITE_AUTH_SECRET`                                       | none, required                                   | At least 32 bytes. Keys for sessions, site sessions, site tokens and the `ds_auth` cookie are derived from it. |
| `DROPSITE_SIGNUP`                                            | `open`                                           | `open` or `closed`. See [accounts.md](accounts.md#sign-up).                                                    |
| `DROPSITE_PUBLISHERS`                                        | `approved`                                       | `approved` or `all`. See [accounts.md](accounts.md#publishers).                                                |
| `DROPSITE_GITHUB_CLIENT_ID`, `DROPSITE_GITHUB_CLIENT_SECRET` | empty                                            | Enable GitHub sign-in.                                                                                         |
| `DROPSITE_GOOGLE_CLIENT_ID`, `DROPSITE_GOOGLE_CLIENT_SECRET` | empty                                            | Enable Google sign-in.                                                                                         |
| `DROPSITE_SMTP_URL`                                          | empty                                            | Enables email delivery, for example `smtp://mailpit:1025`.                                                     |
| `DROPSITE_MAIL_FROM`                                         | empty                                            | Sender address; required when `DROPSITE_SMTP_URL` is set.                                                      |
| `DROPSITE_INTERNAL_PORT`                                     | `3001`                                           | Port of the edge-check endpoint inside the Compose network.                                                    |
| Limit settings                                               | see [limits-and-errors.md](limits-and-errors.md) |                                                                                                                |

The server refuses to start, with a message naming the setting, when
`DROPSITE_AUTH_SECRET` is missing or shorter than 32 bytes, when it equals
`DROPSITE_UPLOAD_SECRET`, when only one of a provider's two settings is set,
or when `DROPSITE_SMTP_URL` is set without `DROPSITE_MAIL_FROM`.

## Migration from milestone 1

On start, the server runs the milestone 2 migrations in one transaction:

1. Creates the auth tables and moves milestone 1 users into them with the same
   ids, `emailVerified: true` and `canPublish: true`. They have no password;
   the operator sets one with `users set-password`, or they sign in with an
   OAuth provider using the same verified email.
2. Adds `kind` (`pat` for existing tokens) and `expiresAt` to tokens, and the
   site incarnation id to sites and deploys.
3. Creates the invite, consent, authorization code, device code, document and
   file tables, the `dropsite_data` role and the row-level security policies.
4. Keeps every existing site's visibility (`public`).

After the migrations, the server calls `setVisibility` for every site, so the
sites volume has the right markers. Existing tokens, sites and deploys keep
working, and sites stay public until their owners change them.

## Health

`GET /healthz` also checks the auth tables (through the `Auth` adapter's
`ping`). The internal edge-check port has no health endpoint of its own.

## Admin commands

See [accounts.md](accounts.md#admin-commands) for the new `users` commands.
`tokens create`, `tokens list` and `tokens revoke` work as in milestone 1;
`tokens list` adds the `kind` column.

## First run

```sh
cd deploy/docker
cp .env.example .env   # set DROPSITE_UPLOAD_SECRET, DROPSITE_AUTH_SECRET, POSTGRES_PASSWORD
docker compose up -d
docker compose exec server dropsite-server users create --email you@example.com --name You
printf 'a-long-password\n' | docker compose exec -T server dropsite-server users set-password --email you@example.com
dropsite login --api-url http://api.localhost:8080/v1   # approve the code in the browser
dropsite init my-site && dropsite deploy
# → http://my-site.apps.localhost:8080/ (private: sign in to open it)
```

## Conformance run

The conformance suite runs against the Compose setup with the `mail` profile,
`DROPSITE_SMTP_URL=smtp://mailpit:1025`, short session windows where a
criterion asks for them, and Chromium (Playwright) for the browser criteria.
