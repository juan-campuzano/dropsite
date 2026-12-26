# The API on Lambda

## Runtime

A new entry point, `packages/server-aws`, runs the same Hono app on Lambda
(Node.js 22, a function URL with response streaming), wired to `storage-s3`,
`db-postgres` and `auth-better-auth`. One function serves both the API host
and the `/_ds/` routes of sites, telling them apart by the host.

- Timeout 60 seconds, and the same for CloudFront's origin response timeout,
  so a request survives a database resume.
- Concurrency capped at 10, which bounds the cost of abuse.
- `GET /healthz` checks nothing that would wake the database: an uptime
  monitor must not keep it billed.
- Requests that can be refused without the database (no token, a malformed
  token, a name with no edge entry) are refused without it.
- Deploy creation, finalize and deletion of one site are serialized across
  instances by a `SiteLock` on a Postgres advisory lock.
- Expired pending files and device codes are cleaned up by a daily
  EventBridge Scheduler task, and on use.

## Database

Aurora PostgreSQL Serverless v2, express configuration, capacity 0 to 1 ACU,
deletion protection on, backups kept 7 days. It is reachable from the
internet through AWS's gateway and accepts IAM tokens only, over TLS.

- The function connects as `dropsite_app`, a role the migrations create with
  only what the server needs: its tables and membership of `dropsite_data`
  and `dropsite_maintenance`. It cannot create roles or change the schema.
- The password is an IAM token signed per connection
  (`DROPSITE_DATABASE_AUTH=iam`).
- **Idle connections must not keep the database awake.** A frozen Lambda
  cannot close them, so the role has `idle_session_timeout` of 60 seconds,
  the pool holds at most 2 connections and reconnects when the server closed
  one.
- Connection timeout 45 seconds, to cover a resume.
- Migrations run from the deploy script as the master user, not on cold start.

## Admin commands

The `dropsite-server` admin commands run on the operator's machine against
the Aurora endpoint, with their AWS credentials: `deploy/aws/admin.sh users
create ...`. No admin operation is exposed over HTTP.

## Settings and secrets

`DROPSITE_AUTH_SECRET`, the upload secret and any OAuth or SMTP secrets are
SSM Parameter Store `SecureString` parameters, created by the setup script and
read at cold start. They never appear in the CDK template or the repository.
The other `DROPSITE_*` settings are function environment variables.

## Email

Off by default. Without it, the operator verifies emails and resets passwords
with admin commands, as milestone 2 describes. With SES SMTP credentials in
`DROPSITE_SMTP_URL`, email works; until AWS grants production access it only
reaches verified addresses.

## Logs

The same structured logs, to CloudWatch, kept 30 days. Lambda URL and
CloudFront request logs stay off, so tokens in paths are not recorded.
