# Deploying on AWS

## The CDK app

`deploy/aws` holds a CDK app in TypeScript, all in `us-east-1` (CloudFront
requires the certificate there). Settings are the apps domain, the API host
and the budget email.

| Stack      | Creates                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Dns`      | The Route 53 zone for the apps domain                                                                                                                        |
| `Dropsite` | Certificates, both distributions, the functions and KeyValueStore, the bucket, the Aurora cluster, the API Lambda, the scheduled task, alarms and the budget |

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
`sites sync`, and prints the URLs.

## Teardown

`deploy/aws/README.md` lists: turn off deletion protection, take a final
snapshot if wanted, empty the bucket, destroy the stacks, check that the
writer instance is gone ([V8](aws-assumptions.md#to-verify-on-a-real-account)),
and remove the `NS` and `CNAME` records.

## Cost

Estimates for one person in `us-east-1`, from list prices. They are not from a
bill.

| Item                                       | A month                 | Basis                                                                                   |
| ------------------------------------------ | ----------------------- | --------------------------------------------------------------------------------------- |
| CloudFront, functions, KeyValueStore reads | 0 USD                   | Inside the [always-free tier](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/) |
| KeyValueStore writes                       | under 0.50 USD          | 1 USD per 1,000 calls; a few per deploy                                                 |
| API Lambda                                 | 0 USD                   | Inside the [free tier](https://aws.amazon.com/lambda/pricing/)                          |
| Lambda@Edge and S3                         | cents                   | Estimate, prices not checked                                                            |
| Route 53 zone                              | 0.50 USD                | [Pricing](https://aws.amazon.com/route53/pricing/)                                      |
| Aurora storage, under 1 GB                 | about 0.10 USD          | 0.10 USD per GB ([pricing](https://aws.amazon.com/rds/aurora/pricing/))                 |
| Aurora compute                             | 0.60 to 3.60 USD        | 0.12 USD per ACU-hour, so about 0.06 an awake hour at 0.5 ACU; 10 to 60 hours           |
| **Total**                                  | **about 1.50 to 5 USD** |                                                                                         |

Only sign-in, deploys, the SDK's data and files, and the CLI wake the
database. Public and private pages do not. **A client that keeps calling, such
as an open tab polling data or a bot reaching a database route, keeps it
awake**: at 0.5 ACU that is about 44 USD a month, and about twice that at the
1 ACU cap. A budget emails the operator at 5 and 10 USD.

New AWS accounts get credits that can cover the first months. Free-plan
accounts have their own Aurora limits (1 GiB per cluster).
