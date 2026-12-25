# Deploy on AWS (placeholder)

A CDK app will provision:

- An S3 bucket with one prefix per site, read by CloudFront through Origin Access Control.
- A CloudFront distribution with a wildcard alias and a wildcard ACM certificate (us-east-1).
- A CloudFront Function that maps `<name>.<your-domain>` to `sites/<name>/` and checks the access cookie of private sites.
- The API (Hono on Lambda), AppSync Events for realtime, and an AWS Budgets alarm.

Bring your own wildcard domain; nothing here is tied to a specific one.
