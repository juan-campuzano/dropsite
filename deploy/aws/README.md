# Deploy on AWS

dropsite on your own AWS account, with a
[Neon](https://neon.com) Postgres database
([spec/milestone-3](../../spec/milestone-3/README.md)). Sites are served at
`https://<name>.<apps-domain>/`. It costs about 0.50 to 1 USD a month
([estimate](../../spec/milestone-3/deploy.md#cost)); a budget emails you at 5
and 10 USD.

## You need

- An AWS account, the [AWS CLI](https://docs.aws.amazon.com/cli/) signed in to
  it, and the account bootstrapped for CDK:
  `pnpm exec cdk bootstrap aws://<account-id>/us-east-1` (run in this folder).
- Node.js 22, pnpm, `openssl`, and `pg_dump` for backups.
- A Neon project in `aws-us-east-1` on the Free plan, with autoscaling capped
  at 0.25 CU. Copy the owner's **direct** connection string.
- A domain whose DNS records you can edit, with a subdomain for sites (the
  apps domain, such as `apps.example.com`) and a host for the API (such as
  `api.example.com`).

```sh
export DROPSITE_APPS_DOMAIN=apps.example.com
export DROPSITE_API_HOST=api.example.com
export DROPSITE_BUDGET_EMAIL=you@example.com
export DROPSITE_OWNER_URL='postgresql://...'   # direct, not -pooler
```

The owner's connection string stays in your shell; it is never stored in AWS.

## First install

1. Check the domain: `dig NS example.com` shows who serves it, and
   `dig CAA example.com` whether certificate authorities are restricted. If
   there are CAA records, one must allow `amazon.com`.
2. Create the zone of the apps domain: `./deploy.sh dns`.
3. At your DNS provider, add the four `NS` records the command printed, for
   the apps domain only. Nothing else in the domain moves.
4. Deploy everything: `./deploy.sh`. CloudFormation waits while the API's
   certificate is validated: in the AWS Certificate Manager console
   (us-east-1), copy the `CNAME` of the certificate for the API host to your
   DNS provider.
5. Add the `CNAME` the script prints, pointing the API host at its
   distribution.
6. Confirm the subscription email AWS sends for the alarms.
7. Create your user and token, and deploy a site:

```sh
./admin.sh users create --email you@example.com --name You --password-stdin
./admin.sh tokens create --email you@example.com
dropsite login --api-url https://api.example.com/v1
dropsite deploy ./my-folder
```

The API reserves 10 concurrent executions, which bounds the cost of abuse.
Some new AWS accounts may run only 10 functions at once, which leaves none to
reserve: ask for a higher quota first, or set `DROPSITE_CONCURRENCY=none` and
let the account's quota be the bound.

## Conformance

Before the instance holds real data, check it against the acceptance criteria.
The suite creates test users and sites, and changes the API function's
settings while it runs, restoring them at the end.

```sh
export NEON_API_KEY=...     # for the idle criterion, M3-API-005
export NEON_PROJECT_ID=...
./conformance.sh
```

It needs `jq`, and takes long: after each change it waits out the edge's
30-second window. Run it before adding `DROPSITE_SMTP_URL`, or it sends mail
to addresses at `example.com`. Afterwards, start the real instance from an
empty database (reset the Neon branch, then `./deploy.sh`).

## Settings

Secrets are `SecureString` parameters under `/dropsite/` in SSM Parameter
Store. `deploy.sh` creates the ones dropsite needs; add
`/dropsite/DROPSITE_SMTP_URL` or `/dropsite/DROPSITE_GITHUB_CLIENT_SECRET`
yourself for email or OAuth. Other settings go in `DROPSITE_SETTINGS` as JSON:

```sh
export DROPSITE_SETTINGS='{"DROPSITE_SIGNUP":"closed"}'
```

Without SMTP, verify emails and reset passwords with `./admin.sh`.

### Realtime

The stack creates an AppSync Events API: pages subscribe to it with a ticket
from the API, and only the API function may publish. To turn live updates off,
set `DROPSITE_REALTIME` to `off` in `DROPSITE_SETTINGS`.

### AI

The API calls Amazon Bedrock with its own IAM role, so there is no key to
keep. The model is Amazon Nova Micro, and each site's AI stays off until its
owner runs `dropsite ai enable`. To use another model, or to turn AI off for
the whole instance:

```sh
# Another model, here through a cross-region inference profile:
export DROPSITE_SETTINGS='{"DROPSITE_AI_MODEL":"us.amazon.nova-micro-v1:0"}'
# Or no AI at all:
export DROPSITE_SETTINGS='{"DROPSITE_AI_PROVIDER":"none"}'
```

Bedrock is billed per token. Check the
[official prices](https://aws.amazon.com/bedrock/pricing/) before turning AI
on for a site; the daily token caps (`DROPSITE_AI_TOKENS_PER_DAY`) bound the
cost, and the budget alarm includes it.

## Upgrade

```sh
git pull
./backup.sh
./deploy.sh
```

`deploy.sh` migrates the database, deploys the stacks and rebuilds the edge
entries (`./admin.sh sites sync`, which is safe to run at any time).

## Backups and restore

The Free plan restores only the last 6 hours. `./backup.sh` writes a dump to
the current folder. To restore one:

```sh
pg_restore --clean --if-exists --no-owner -d "$DROPSITE_OWNER_URL" dropsite-<date>.dump
./setup.sh
./admin.sh sites sync
```

Site files live in S3 and are not in the dump.

## When the database allowance runs out

Neon suspends the database until the next month. Public pages and private
pages of signed-in visitors keep being served; sign-in, deploys and data
answer 503 and the alarm emails you. Moving the Neon project to the Launch
plan restores service.

## Teardown

1. Take a last dump if you want it: `./backup.sh`.
2. Destroy the stacks:
   `pnpm exec cdk destroy --all -c appsDomain=$DROPSITE_APPS_DOMAIN -c apiHost=$DROPSITE_API_HOST -c budgetEmail=$DROPSITE_BUDGET_EMAIL`.
   Lambda@Edge replicas take a few hours to go: if deleting its function
   fails, run the command again later. If the `Dns` stack fails to delete,
   remove the certificate's `_...` `CNAME` left in the zone, in the Route 53
   console, and run it again.
3. Empty and delete the bucket, which the stacks leave behind:
   `aws s3 rb s3://<bucket> --force`.
4. Delete the parameters:
   `aws ssm delete-parameters --names $(aws ssm get-parameters-by-path --path /dropsite --query 'Parameters[].Name' --output text)`.
5. Delete the Neon project.
6. Delete the logs Lambda@Edge left in the regions it ran in:

   ```sh
   for region in $(aws ec2 describe-regions --query 'Regions[].RegionName' --output text); do
     for group in $(aws logs describe-log-groups --region "$region" \
       --log-group-name-prefix /aws/lambda/us-east-1.Dropsite- \
       --query 'logGroups[].logGroupName' --output text); do
       aws logs delete-log-group --region "$region" --log-group-name "$group"
     done
   done
   ```

7. Remove the `NS` and `CNAME` records at your DNS provider.
8. Check that nothing billable is left: `./teardown-check.sh`.
