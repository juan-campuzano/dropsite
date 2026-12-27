# storage-s3

`SiteStorage` for the AWS deployment
([spec/milestone-3/storage.md](../../../spec/milestone-3/storage.md)): site
versions and user files in one private S3 bucket, and the CloudFront
KeyValueStore saying which version of each site is live.

The adapter works on two small interfaces, `ObjectStore` and `EdgeStore`
(`src/stores.ts`), so that its rules are tested with in-memory stores. Their
AWS SDK bindings are not written yet.
