# Milestone 2: sign-in, private sites, and the SDK's `db`, `files` and `auth`

Status: **draft for review**. Code for milestone 2 is written and tested
against this specification once it is approved. See
[the roadmap](../../docs/roadmap.md) for scope and exit criteria.

## What milestone 2 delivers

People sign in to the instance with an email and password (or GitHub and
Google, when the operator configures them). The CLI logs in with the
device-code flow. Sites are **private by default**: only the owner and the
people they invite can open them. A site can also be open to anyone with an
account (`signed-in`) or to everyone (`public`).

Each site gets a small backend without writing one: the browser SDK, loaded
with `<script src="/_ds/sdk.js">`, offers `auth.user()`, document
collections (`db.collection(name)`) and file uploads (`files.upload(file)`),
isolated per site and per user and held to quotas.

## Documents

| Document                                             | Covers                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------ |
| [accounts.md](accounts.md)                           | Users, sign-in on the API host, sign-up policy, publishers, email        |
| [tokens-and-cli-login.md](tokens-and-cli-login.md)   | Token kinds, the device-code flow, managing tokens                       |
| [visibility-and-access.md](visibility-and-access.md) | Visibility, invites, consent and the access rules for every surface      |
| [site-sign-in.md](site-sign-in.md)                   | The `/_ds/` routes: PKCE sign-in, site session cookie, site tokens, CORS |
| [edge.md](edge.md)                                   | Changes to the milestone 1 edge rules                                    |
| [data.md](data.md)                                   | Document collections (`db`)                                              |
| [files.md](files.md)                                 | User file uploads (`files`)                                              |
| [sdk.md](sdk.md)                                     | The browser SDK                                                          |
| [cli.md](cli.md)                                     | CLI changes: device login, keychain, sharing, tokens, `init` for agents  |
| [limits-and-errors.md](limits-and-errors.md)         | New limits, rate limits and error codes                                  |
| [docker.md](docker.md)                               | Docker changes: new settings, email, migration from milestone 1          |
| [acceptance.md](acceptance.md)                       | Acceptance criteria, one test each                                       |

The HTTP API is defined in [`../openapi.yaml`](../openapi.yaml) (version
`0.2.0`, operations marked `x-dropsite-milestone: 2`). The adapter interfaces
are in [`packages/server/src/ports.ts`](../../packages/server/src/ports.ts) and
the limit defaults in
[`packages/server/src/limits.ts`](../../packages/server/src/limits.ts).
Everything in [milestone 1](../milestone-1/) still holds unless a document
here changes it, and the changes are listed below.

## Conventions

The conventions of [milestone 1](../milestone-1/README.md#conventions) apply.
Acceptance criteria IDs have the form `M2-<AREA>-<NNN>`.

New terms:

| Term             | Meaning                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| API host         | The host of the API origin, for example `api.localhost`. It serves `/v1`, the sign-in pages and the auth routes.                      |
| Site origin      | `<scheme>://<name>.<apps-domain>[:<port>]`, the origin of a site's pages.                                                             |
| Platform session | A user's signed-in session on the API host (cookie `ds_session`). Never sent to sites.                                                |
| Site session     | A signed cookie (`ds_site`) on one site origin, set by `/_ds/callback`. Lets the edge serve a non-public site and the SDK get tokens. |
| Site token       | A short-lived bearer token (`ds_site_...`) the SDK sends to the API. Valid for one user and one site.                                 |
| Account token    | A personal access token (`ds_pat_...`) or a CLI token (`ds_cli_...`). Acts as its user on the account API.                            |
| Visitor          | Whoever requests a site's pages, signed in or not.                                                                                    |
| Member           | For a private site: the owner, or a user whose verified email is on the site's invite list.                                           |
| Publisher        | A user who may claim sites. See [accounts.md](accounts.md#publishers).                                                                |
| Site incarnation | One life of a site name, from claim to deletion. Invites, consents, documents and files belong to one incarnation.                    |

## Changes to milestone 1

Milestone 1 criteria keep their IDs. These change from milestone 2 on:

| What                             | Milestone 1                             | Milestone 2                                                                                                                    |
| -------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Default visibility of a new site | `public`, others refused                | `private`. `signed-in` and `public` are accepted. `visibility_not_supported` is retired.                                       |
| Who creates users                | The operator                            | The operator, and people who sign up when sign-up is open                                                                      |
| Who may claim sites              | Every user                              | Publishers only (`403 publishing_not_allowed` otherwise)                                                                       |
| Where users live                 | `Registry`                              | The `Auth` adapter. `Registry` keeps tokens, sites, deploys, invites, consents and codes.                                      |
| Tokens                           | Operator-made `ds_pat_` only            | Users can also create and revoke their own; the CLI gets `ds_cli_` tokens from the device flow; the SDK uses `ds_site_` tokens |
| `/_ds/` on a site                | Always the platform 404                 | A few platform routes (see [site-sign-in.md](site-sign-in.md)); any other `/_ds/` path is still the platform 404               |
| Edge cookies                     | The edge never sets cookies             | Only `/_ds/callback`, `/_ds/session` and `/_ds/logout` set or clear the site session cookie                                    |
| `PUT /uploads/{uploadToken}`     | Deploy blobs only                       | Also user files; answers CORS preflights from the site origin bound in a file upload token                                     |
| CLI token storage                | Config file, mode `0600`                | OS keychain; the config file only where no keychain is available                                                               |
| CLI deploy skip list             | `.git/`, `node_modules/`, dotfiles, ... | Also `AGENTS.md` and `CLAUDE.md` at the deployed folder's root                                                                 |
| `SiteStorage.acceptUpload`       | Bound to deploys                        | Takes an upload target that is a deploy or a file                                                                              |
| Settings required to start       | `DROPSITE_UPLOAD_SECRET`                | Also `DROPSITE_AUTH_SECRET`                                                                                                    |

Milestone 1 criteria that change:

- **M1-NAME-009** is removed. M2-VIS-001 to M2-VIS-003 replace it.
- **M1-NAME-010** now expects `visibility` to be `private` for a site claimed
  without one.
- **M1-EDGE-008** now requests `/_ds/` and `/_ds/no-such-route`, both the
  platform 404. `/_ds/callback` is a platform route.
- **M1-CLI-001** now expects the token in the OS keychain, or in the config
  file with mode `0600` when `DROPSITE_CREDENTIAL_STORE=file` (as in CI).
- **M1-DOCKER-001** now sets three secrets (`DROPSITE_AUTH_SECRET` added).
- Milestone 1 criteria that read a site through the edge run against sites
  the suite claims with `"visibility": "public"`, or, for CLI criteria,
  deploys made with `--public`. Their expected results do not change.
