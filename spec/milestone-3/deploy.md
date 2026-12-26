# Deploying on AWS

## The CDK app

`deploy/aws` holds a CDK app in TypeScript, all in `us-east-1` (CloudFront
requires the certificate there). Settings are the apps domain, the API host
and the budget email.

The database is not part of the app. Before the first deploy, the operator
creates a Neon account and a project in `aws-us-east-1`, sets the
autoscaling maximum to 0.25 CU, and gives the setup script the owner's direct
connection string. The script creates `dropsite_app`
([api.md](api.md#roles-and-row-level-security)) and stores its pooled
connection string in SSM.

| Stack      | Creates                                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `Dns`      | The Route 53 zone for the apps domain                                                                                                    |
| `Dropsite` | Certificates, both distributions, the functions and KeyValueStore, the bucket, the API Lambda, the scheduled task, alarms and the budget |

`deploy/aws/README.md` must take a new operator through setup, upgrade and
teardown.

## Domain

1. Run the `dig` commands of
   [aws-assumptions.md](aws-assumptions.md#nameservers-and-caa-records-of-juan-campuzanodev).
2. Deploy `Dns`.
3. At the DNS provider that serves `juan-campuzano.dev` today, add the zone's
   four `NS` records for `apps`. Nothing else in the domain moves. If CAA
   records exist, one must allow `amazon.com`.
4. Deploy `Dropsite`. Its certificate for `*.<apps-domain>` validates in the
   new zone. The certificate for the API host validates through one `CNAME`
   that you add at today's provider, and a second `CNAME` points the API host
   at its distribution.

These DNS changes are made by the operator, never by the CDK app or an agent
without their approval.

## Deploy and upgrade

`deploy/aws/deploy.sh` builds, deploys the stacks, runs the migrations and
`sites sync`, and prints the URLs. It reads the owner's direct connection
string from the operator's environment and does not store it.

## Backups

The Free plan can restore to any point in the last 6 hours only.
`deploy/aws/backup.sh` writes a `pg_dump` of the database to the operator's
machine; `deploy/aws/README.md` says to run it before upgrades and how to
restore it.

## Teardown

`deploy/aws/README.md` lists: take a final dump if wanted, empty the bucket,
destroy the stacks, delete the SSM parameters and the Neon project, and remove
the `NS` and `CNAME` records.

## Cost

Estimates for one person in `us-east-1`, from list prices. They are not from a
bill.

| Item                                       | A month                 | Basis                                                                                       |
| ------------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------- |
| CloudFront, functions, KeyValueStore reads | 0 USD                   | Inside the [always-free tier](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/)     |
| KeyValueStore writes                       | under 0.50 USD          | 1 USD per 1,000 calls; a few per deploy                                                     |
| API Lambda                                 | 0 USD                   | Inside the [free tier](https://aws.amazon.com/lambda/pricing/)                              |
| Lambda@Edge and S3                         | cents                   | Estimate, prices not checked                                                                |
| Route 53 zone                              | 0.50 USD                | [Pricing](https://aws.amazon.com/route53/pricing/)                                          |
| Neon Postgres, Free plan                   | 0 USD                   | 100 CU-hours, 1 GB and 5 GB of transfer ([plans](https://neon.com/docs/introduction/plans)) |
| **Total**                                  | **about 0.50 to 1 USD** |                                                                                             |

Only sign-in, deploys, the SDK's data and files, and the CLI wake the
database. Public and private pages do not.

The Free plan stops instead of charging. **A client that keeps calling, such
as an open tab polling data or a bot reaching a database route, uses the 400
awake hours in about 17 days**, and the database stays off until the next
month ([what still works](api.md#when-the-allowance-runs-out)). The Launch
plan has no monthly minimum, at 0.106 USD per CU-hour and 0.35 USD per GB: a
database awake all month at 0.25 CU would be about 19 USD, and light use 1 to
2 USD. The AWS budget, which emails at 5 and 10 USD, does not see Neon.
