# Milestone 3: the AWS adapter

Status: **draft for review**. Code for milestone 3 is written and tested
against this specification once it is approved. See
[the roadmap](../../docs/roadmap.md) for scope and exit criteria.

## What milestone 3 delivers

The same dropsite contract running on AWS, on a real wildcard domain: sites at
`https://<name>.apps.juan-campuzano.dev` and the API at
`https://api.juan-campuzano.dev`, set up with one CDK app. The HTTP API, the
CLI commands and the browser SDK stay as they are. The domain is a setting:
another operator passes their own.

## Documents

| Document                                 | Covers                                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| [aws-assumptions.md](aws-assumptions.md) | What the documentation and tests confirm, what they rule out, and V1-V7 |
| [edge.md](edge.md)                       | CloudFront, the edge functions, caching and the consistency window      |
| [storage.md](storage.md)                 | `storage-s3`: layout, uploads, finalize, user files, cleanup            |
| [api.md](api.md)                         | The server on Lambda, the database, admin commands, settings            |
| [deploy.md](deploy.md)                   | The CDK app, the domain, teardown and cost                              |
| [acceptance.md](acceptance.md)           | Acceptance criteria and how milestones 1 and 2 apply on AWS             |

## Changes from the design doc

The roadmap planned the backend on Amplify (Postgres, Data API and managed
Better Auth) behind the CloudFront Free plan. The documentation rules out
three of those choices, and the other rows follow from that. Each row is a
decision this spec asks you to approve.

| Planned                                 | Proposed                                                      | Why                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Amplify Postgres through `db-postgrest` | Neon Postgres (Free plan), `db-postgres`                      | Amplify's direct connection is not subject to row-level security and cannot switch role; its Data API applies policies only to users of Amplify's own auth |
| Amplify's managed Better Auth           | The `auth-better-auth` adapter of milestone 2, inside the API | The `Auth` port needs operations managed auth does not give the server, such as setting a password                                                         |
| CloudFront Free flat-rate plan          | CloudFront pay-as-you-go, inside its always-free tier         | The Free plan has no KeyValueStore, custom cache policies or custom response headers                                                                       |
| About 1 to 2 USD a month                | About 0.50 to 1 USD ([cost](deploy.md#cost))                  | The database is free within its monthly allowance                                                                                                          |
| `db-postgrest` adapter                  | Dropped from milestone 3                                      | Nothing uses it                                                                                                                                            |
| Deploy visible after a CDN invalidation | Visible after a KeyValueStore update, with no invalidation    | Each version has its own object prefix                                                                                                                     |

### The database: what Neon trades away

- The data lives outside the AWS account, in a second provider with its own
  account and terms, and the CDK app does not manage it.
- The API connects with a password, not an IAM role.
- When the Free allowance runs out, sign-in, deploys and data stop until the
  next month or a paid plan.
- Restoring is limited to the last 6 hours, plus the operator's own dumps.

Aurora PostgreSQL Serverless v2 keeps everything in AWS with IAM sign-in, at
about 1.50 to 5 USD a month and about 15 seconds to wake; it was proposed
first and not chosen. Supabase's free project pauses after a week without use.
Amplify's free Postgres cannot enforce the row-level security that
[milestone 2](../milestone-2/data.md#isolation) requires.

## What stays the same

- The HTTP API ([`../openapi.yaml`](../openapi.yaml)) has no new operations
  and no changed schemas. Its version becomes `0.3.0` when the milestone
  ships.
- The server core, `db-postgres`, `auth-better-auth`, the SDK and the CLI
  are reused. The changes to them are listed below.
- The Docker setup and its behavior do not change.

## Changes to shared code

| Where                       | Change                                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `SiteStorage.setVisibility` | Also takes the site incarnation id. "Resolves once the edge will use it" becomes "once the edge's source of truth has it"         |
| New `SiteLock` port         | `run(site, fn)`: one deploy operation per site at a time, across processes. The keyed mutex implements it for Docker              |
| `db-postgres`               | A least-privilege app role that can switch to the data roles, and reconnecting on a closed connection ([api.md](api.md#database)) |
| Server core                 | Client address and site host from trusted edge headers; background work also runs as a scheduled task                             |
| CLI                         | When an upload is refused, hash the file again and report a change on disk, whatever the refusal's code                           |

## Behavior that differs on AWS

| What                                   | Docker                          | AWS                                                                                     |
| -------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| Deploy, delete and visibility          | Take effect on the next request | Within the [consistency window](edge.md#consistency-window)                             |
| Removing access of a signed-in visitor | Immediate at the edge           | Pages may load until the edge session window ends (1 hour); data and files stop at once |
| Upload errors                          | `422`, `410` from the API       | S3's own errors ([storage.md](storage.md#uploads))                                      |
| First API call after idle              | Immediate                       | Under a second more while the database wakes, longer after a week idle                  |
| API down                               | Private sites answer `503`      | Private sites keep serving visitors who hold a session                                  |
| `GET /healthz`                         | Checks the database             | Does not touch the database                                                             |
| Database                               | A container you run             | Neon, outside AWS, within a monthly allowance                                           |

## Conventions

The conventions of [milestone 1](../milestone-1/README.md#conventions) apply.
Acceptance criteria IDs have the form `M3-<AREA>-<NNN>`.
