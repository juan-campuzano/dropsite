# The API on Lambda

## Runtime

A new entry point, `packages/server-aws`, runs the same Hono app on Lambda
(Node.js 22, a function URL with response streaming), wired to `storage-s3`,
`db-postgres` and `auth-better-auth`. One function serves both the API host
and the `/_ds/` routes of sites, telling them apart by the host.

- Timeout 60 seconds, and the same for CloudFront's origin response timeout,
  so a large deploy can be finalized.
- Concurrency capped at 10, which bounds the cost of abuse.
- `GET /healthz` checks nothing that would wake the database: an uptime
  monitor must not spend its compute allowance.
- Requests that can be refused without the database (no token, a malformed
  token, a name with no edge entry) are refused without it.
- Deploy creation, finalize and deletion of one site are serialized across
  instances by a `SiteLock` on a transaction-scoped Postgres advisory lock,
  held in its own transaction for the length of the operation.
- Expired pending files and device codes are cleaned up by a daily
  EventBridge Scheduler task, and on use.

## Database

[Neon](https://neon.com/pricing) Postgres on the Free plan, in the
`aws-us-east-1` region, next to the Lambda. Autoscaling is capped at 0.25 CU,
which makes the monthly allowance of 100 CU-hours last 400 awake hours. The
compute suspends after 5 minutes without queries and the next connection
wakes it.

The project lives outside the AWS account: the operator creates it, and the
CDK app does not manage it. The database is reachable from the internet with
a password, over TLS with certificate verification (`sslmode=verify-full`).

| Who                           | Role           | Endpoint           | Where the password lives    |
| ----------------------------- | -------------- | ------------------ | --------------------------- |
| The API                       | `dropsite_app` | Pooled (`-pooler`) | SSM `SecureString`          |
| Migrations and admin commands | Project owner  | Direct             | The operator's machine only |

### Roles and row-level security

The project owner holds `BYPASSRLS`, so the API never connects as it. The
setup script creates `dropsite_app` with SQL and a generated password: no
`BYPASSRLS`, no `CREATEROLE`, no table ownership, no direct privileges on the
data tables. It can only switch to the data roles:

```sql
GRANT dropsite_data, dropsite_maintenance TO dropsite_app
  WITH INHERIT FALSE, SET TRUE;
```

The explicit `SET TRUE` matters. From PostgreSQL 16, a role that is not a
superuser and creates a role is its member without the right to switch to it,
and the current migrations skip the grant in that case
([what was tested](aws-assumptions.md#tested-on-a-local-postgresql-16)).
The Docker setup connects as a superuser and is not affected.

### Behind the transaction pooler

The pooler hands a server connection to another client after each
transaction. `db-postgres` and `auth-better-auth` therefore keep no state in a
session: the role is set with `SET LOCAL ROLE`, the isolation settings with
`set_config(..., true)`, and advisory locks are transaction-scoped. No `SET`,
session advisory lock or `LISTEN` is allowed in the server.

### Connections

- The pool holds at most 3 connections per instance.
- Neon closes idle connections when it suspends. The pool drops a dead
  connection and retries once on a new one.
- No transaction outlives its request: an open one keeps the compute awake.
- Connection timeout 15 seconds, to cover a slow wake.

### When the allowance runs out

Neon suspends the compute until the next month. Public pages and private
pages of signed-in visitors keep being served; sign-in, deploys and data
answer `503 service_unavailable`, and an alarm on those answers emails the
operator. Moving to the Launch plan restores service
([cost](deploy.md#cost)).

## Admin commands

The `dropsite-server` admin commands run on the operator's machine against the
direct endpoint, as the owner: `deploy/aws/admin.sh users create ...`. No
admin operation is exposed over HTTP.

## Settings and secrets

`DROPSITE_AUTH_SECRET`, the upload secret, the app role's `DATABASE_URL` and
any OAuth or SMTP secrets are SSM Parameter Store `SecureString` parameters,
created by the setup script and read at cold start. They never appear in the
CDK template or the repository. The other `DROPSITE_*` settings are function
environment variables.

## Email

Off by default. Without it, the operator verifies emails and resets passwords
with admin commands, as milestone 2 describes. With SES SMTP credentials in
`DROPSITE_SMTP_URL`, email works; until AWS grants production access it only
reaches verified addresses.

## Logs

The same structured logs, to CloudWatch, kept 30 days. Lambda URL and
CloudFront request logs stay off, so tokens in paths are not recorded.
