# server-aws

The dropsite API on AWS Lambda
([spec/milestone-3/api.md](../../spec/milestone-3/api.md)).

- `src/handler.ts`: the function URL handler (response streaming) and the
  scheduled maintenance handler.
- `src/app.ts`: the same Hono app as Docker, wired to `storage-s3` and
  `db-postgres`. It refuses requests without the edge's origin secret.
- `src/admin-main.ts`: the operator's commands, run through
  `deploy/aws/admin.sh`.

Settings are the `DROPSITE_*` variables, plus `DROPSITE_BUCKET`,
`DROPSITE_KVS_ARN` and `DROPSITE_SSM_PREFIX`, under which the secrets are
`SecureString` parameters named like the variables they set.
