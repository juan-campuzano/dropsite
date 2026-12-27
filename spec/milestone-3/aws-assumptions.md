# AWS and database assumptions

The design doc marked some points as unconfirmed
([issue #18](https://github.com/juan-campuzano/dropsite/issues/18)). This page
records what AWS and Neon documentation said on 26 December 2026, what was
tested on a local PostgreSQL, and what still needs real accounts. Documentation can change: check the linked pages again
when implementing.

## The design doc's questions

### Does the Amplify Data API accept a Better Auth user token and apply RLS?

Only for users of the backend's own Amplify auth. The Data API runs a request
as `anon` (publishable key), `authenticated` (plus a token of a sign-in
through Amplify auth) or `service_role` (AWS SigV4), and `service_role`
bypasses row-level security
([API keys and roles](https://docs.aws.amazon.com/amplify/latest/userguide/backend-keys.html)).
A direct connection logs in as `amplify_admin`, to which row-level security
does not apply
([connect](https://docs.aws.amazon.com/amplify/latest/userguide/backend-database-connect.html))
and which cannot switch to another role
([RLS](https://docs.aws.amazon.com/amplify/latest/userguide/backend-rls.html)).

dropsite's server is the only database client, and it isolates sites by
switching to the `dropsite_data` role with forced policies. **Neither Amplify
path supports that.** Fallback: Neon Postgres ([below](#neon-as-the-database)).

### Does Amplify's Better Auth support consent, device flow, PKCE and JWKS?

The documented plugins are magic link, email code, passkey, two-factor and
generic OAuth; device authorization, an OIDC provider and JWKS are not
documented
([auth configuration](https://docs.aws.amazon.com/amplify/latest/userguide/backend-auth-config.html)).
The question no longer matters: milestone 2 implements consent, the device
flow and PKCE in the server core. What matters is the `Auth` port, which needs
to create users with an id and set passwords, and the direct database
connection can only read a few columns of the user table. Fallback:
self-hosted `auth-better-auth`.

### Does the CloudFront Free plan accept a wildcard alias and a Lambda URL?

The documentation does not say. The plan is ruled out anyway: it lacks
KeyValueStore, custom cache policies, custom response header policies and
origin failover, it is limited to 5 cache behaviors, and accounts on the AWS
Free Tier are not eligible
([flat-rate plans](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html)).
Pay-as-you-go includes all features and an always-free tier of 1 TB of
transfer, 10 million requests, 2 million function invocations and 2 million
KeyValueStore reads a month
([pricing](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/)).

### Can a paused Amplify backend be resumed from code?

The documentation gives only the CLI command `aws amplifygen3 backend resume`,
which a script can run; no API operation is documented, and nothing resumes a
backend on its own
([capacity](https://docs.aws.amazon.com/amplify/latest/userguide/backend-capacity.html#backend-capacity-resume)).
With Neon the question goes away: a new connection wakes a suspended compute
([compute lifecycle](https://neon.com/docs/introduction/compute-lifecycle)).

### Nameservers and CAA records of juan-campuzano.dev

**Not checked**: the environment that wrote this spec cannot query DNS. Run
before delegating `apps` (see [deploy.md](deploy.md#domain)):

```sh
dig NS juan-campuzano.dev +short
dig CAA juan-campuzano.dev +short
```

## Facts the design relies on

| Fact                                                                                                       | Source                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CloudFront Functions: 10 KB of code, 2 MB of memory                                                        | [quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html)                                                                                                                                                |
| Runtime 2.0 has HMAC-SHA256 and KeyValueStore                                                              | [runtime 2.0](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html)                                                                                                                             |
| `Host` is read-only in viewer request; viewer response functions do not run on 4xx and 5xx from the origin | [edge restrictions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-function-restrictions-all.html)                                                                                                                        |
| KeyValueStore: 1 KB values, 5 MB per store, updates reach the edge in a few seconds                        | [quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html), [announcement](https://aws.amazon.com/blogs/aws/introducing-amazon-cloudfront-keyvaluestore-a-low-latency-datastore-for-cloudfront-functions) |
| A Lambda@Edge response generated on origin events is at most 1 MB                                          | [quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html)                                                                                                                                                |
| Lambda URL behind origin access control needs the body's SHA-256 from the client on `POST` and `PUT`       | [restrict access](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)                                                                                                            |
| Lambda: 6 MB buffered request and response, 200 MB streamed response                                       | [quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html)                                                                                                                                                                  |
| S3 refuses an upload whose SHA-256 differs from `x-amz-checksum-sha256` (`BadDigest`)                      | [integrity](https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity-upload.html)                                                                                                                                           |
| A new SES account only sends to verified addresses until production access is granted                      | [SES](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)                                                                                                                                                                    |

## Neon as the database

| Fact                                                                                                                                            | Source                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Runs in `aws-us-east-1`, chosen when the project is created                                                                                     | [regions](https://neon.com/docs/introduction/regions)                     |
| Free: 100 CU-hours and 1 GB a project, 5 GB of transfer, at most 2 CU, 6 hours of restore history                                               | [plans](https://neon.com/docs/introduction/plans)                         |
| Free computes suspend after 5 minutes of inactivity, which cannot be turned off                                                                 | [scale to zero](https://neon.com/docs/guides/scale-to-zero-guide)         |
| Waking takes a few hundred milliseconds, longer after more than 7 days idle                                                                     | [compute lifecycle](https://neon.com/docs/introduction/compute-lifecycle) |
| Idle open connections do not keep it awake and are closed; an open transaction does keep it awake                                               | same page                                                                 |
| Free projects are not paused for inactivity                                                                                                     | [FAQ](https://neon.com/faqs/does-neon-pause-inactive-projects)            |
| Running out of CU-hours suspends the compute until the next period; connections fail with `53000`                                               | [plans](https://neon.com/docs/introduction/plans)                         |
| The owner role belongs to `neon_superuser`, which has `CREATEROLE` and `BYPASSRLS`                                                              | [roles](https://neon.com/docs/manage/roles)                               |
| A role created with SQL does not belong to `neon_superuser`                                                                                     | same page                                                                 |
| The pooler is PgBouncer in transaction mode: `SET LOCAL` and `set_config(..., true)` are safe; session `SET` and session advisory locks are not | [pooling](https://neon.com/docs/connect/connection-pooling)               |

### Tested on a local PostgreSQL 16

Not on Neon. With the current migrations applied by a role like Neon's owner
(not a superuser, with `CREATEROLE` and `BYPASSRLS`):

- **The migrations run, and `SET LOCAL ROLE dropsite_data` then fails** with
  `permission denied to set role`: creating a role no longer includes the
  right to switch to it, and the migration skips its grant.
- With a separate `dropsite_app` role granted the data roles
  `WITH INHERIT FALSE, SET TRUE`, the `documents` policies hold: another
  site sees and writes nothing, another user does not see an owner document,
  and without switching role no row is visible.
- `dropsite_app` cannot create a role, alter the table or switch to the owner.
- Through PgBouncer in transaction mode, with one server connection reused by
  a second client, neither the role nor the site setting carried over.

## To verify on real accounts

The first implementation issue is this spike. It needs an AWS account and a
Neon project, and creates billable AWS resources, so it starts only when you
provide them and say so. Each item has a fallback; a failed item changes this
spec in a pull request before the code that depends on it.

| #   | Verify                                                                                             | If it fails                                             |
| --- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| V1  | On Neon, the `db-postgres` contract and isolation tests pass as `dropsite_app` through the pooler  | Stop and revisit the database choice                    |
| V2  | The owner can create `dropsite_app` with SQL, it has no `BYPASSRLS`, and it connects to the pooler | Create it with the Neon CLI and adjust its grants       |
| V3  | From the Lambda, a first request after 10 minutes and after a day answers within a few seconds     | Raise the connection timeout and document the delay     |
| V4  | A presigned upload with signed checksum and length works from the CLI and from a browser with CORS | Sign the checksum only and check the length at finalize |
| V5  | The edge function with HMAC and KeyValueStore fits in 10 KB and in its compute limit               | Move the session check to Lambda@Edge                   |
| V6  | A KeyValueStore change is served within 30 seconds                                                 | Document the measured window                            |
| V7  | A 10 MiB user file streams from the Lambda URL through CloudFront                                  | Serve files from S3 with signed URLs                    |
