# @dropsite/conformance

The milestone 1 acceptance criteria
([spec/milestone-1/acceptance.md](../../spec/milestone-1/acceptance.md)) run
over HTTP against a live deployment: the API with every response validated
against [`spec/openapi.yaml`](../../spec/openapi.yaml), the edge, and the
built CLI. Test titles start with the criterion ID.

```sh
cd deploy/docker && cp .env.example .env   # set DROPSITE_UPLOAD_SECRET and DROPSITE_AUTH_SECRET
docker compose up -d
cd ../.. && sh deploy/docker/conformance.sh          # all profiles
sh deploy/docker/conformance.sh default              # one profile
```

## Profiles

Some criteria need settings other than the defaults. `conformance.sh`
restarts the server with each profile's settings and runs the suite with
`CONFORMANCE_PROFILE`; tests of other profiles are skipped.

| Profile       | Settings                                                                           | Criteria                                 |
| ------------- | ---------------------------------------------------------------------------------- | ---------------------------------------- |
| `default`     | `DROPSITE_RESERVED_NAMES=medium`                                                   | everything else                          |
| `tight`       | cooldown 0 days, deploy TTL 5 s, 3 deploys and 2 claims per hour, 1,024-byte files | OWN-005, DEPLOY-011, LIMIT-005, 006, 007 |
| `many-claims` | 100 claims per hour                                                                | NAME-008, OWN-006 (21 claims in an hour) |

## Where the other criteria run

- Adapter criteria (`M1-FS-*`, the registry part of `M1-AUTH-006`) run
  against the adapters in their own packages.
- `M1-DOCKER-*` and `M1-EDGE-016` (server container stopped) run in
  `deploy/docker/smoke-test.sh`.
- `M1-CLI-018` needs an API that answers 503 on demand, so it runs in
  `packages/cli` against a scripted API.

`pnpm check:criteria` fails CI if any criterion has no test.

## Settings

| Variable              | Default                                             |
| --------------------- | --------------------------------------------------- |
| `CONFORMANCE_API_URL` | `http://api.localhost:8080/v1`                      |
| `CONFORMANCE_EDGE`    | `127.0.0.1:8080` (requests carry the Host)          |
| `CONFORMANCE_APPS`    | `apps.localhost:8080`                               |
| `CONFORMANCE_ADMIN`   | `docker compose ... exec -T server dropsite-server` |
| `CONFORMANCE_CLI`     | `packages/cli/dist/bin.js`                          |
