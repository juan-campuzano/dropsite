# @dropsite/adapter-db-postgres

Postgres adapters for `@dropsite/server`.

- `createPostgresRegistry` implements the `Registry` port for milestone 1:
  users, access tokens (SHA-256 only), sites with name cooldowns, deploys and
  rate-limit counters. `migrate()` applies the schema in `src/migrations.ts`
  under an advisory lock, so it is safe to run on every server start.
- `createDbPostgresAdapter` (the per-site `Database` port) arrives in
  milestone 2.

## Tests

The tests run the shared registry contract from `@dropsite/server/testing`
against a real database, each test in a fresh schema:

```sh
DATABASE_URL_TEST=postgres://postgres@localhost:5432/dropsite_test pnpm --filter @dropsite/adapter-db-postgres test
```

Without `DATABASE_URL_TEST` they are skipped locally. CI provides a Postgres
service and requires them.
