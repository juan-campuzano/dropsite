# @dropsite/conformance

In the Docker run, `fake-ai.mjs` stands in for the AI model.

The acceptance criteria of milestones 1 and 2
([milestone 1](../../spec/milestone-1/acceptance.md),
[milestone 2](../../spec/milestone-2/acceptance.md)), and the live ones of
[milestone 3](../../spec/milestone-3/acceptance.md), run over HTTP against a
live deployment: the API with every response validated against
[`spec/openapi.yaml`](../../spec/openapi.yaml), the edge, site sign-in, the
built CLI, and the SDK in Chromium. Test titles start with the criterion ID.

The milestone 2 people (Ana, Ben, Cid, Dee) sign up through `/signup` and the
operator's admin commands make them verified publishers. That keeps password
sign-ins, which the server limits to 10 per 15 minutes per client IP, for the
few criteria about signing in.

```sh
cd deploy/docker && cp .env.example .env   # set DROPSITE_UPLOAD_SECRET and DROPSITE_AUTH_SECRET
docker compose up -d
cd ../..
pnpm --filter @dropsite/conformance exec playwright-core install chromium   # for the SDK criteria
CONFORMANCE_BROWSER=1 sh deploy/docker/conformance.sh   # all profiles, with Mailpit
sh deploy/docker/conformance.sh default                 # one profile
```

## Profiles

Some criteria need settings other than the defaults. `conformance.sh`
restarts the server with each profile's settings and runs the suite with
`CONFORMANCE_PROFILE`; tests of other profiles are skipped.

| Profile        | Settings                                                                                 | Criteria                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `default`      | `DROPSITE_RESERVED_NAMES=medium`                                                         | everything else                                                                                      |
| `tight`        | cooldown 0 days, deploy TTL 5 s, 3 deploys and 2 claims per hour, 1,024-byte files       | OWN-005, DEPLOY-011, LIMIT-005, 006, 007                                                             |
| `many-claims`  | 100 claims per hour                                                                      | NAME-008, OWN-006 (21 claims in an hour)                                                             |
| `short-tokens` | site tokens last 20 s                                                                    | SDK-009                                                                                              |
| `small`        | 5 documents and 2 collections per site, 5 writes per minute, 1,000 upload bytes per site | DB-011, 012, 013, FILES-005 (bytes)                                                                  |
| `publishing`   | everyone may publish, 1 user file per site                                               | ACCT-011, FILES-005 (count)                                                                          |
| `closed`       | sign-up closed                                                                           | ACCT-002                                                                                             |
| `ai-off`       | no AI provider                                                                           | M4-AI-004                                                                                            |
| `ai-budget`    | none; runs after every other AI criterion                                                | M4-AI-006 (uses up the instance's AI budget for the day)                                             |
| `live`         | none; AWS only                                                                           | M3 live criteria (`test/aws-live.test.ts`)                                                           |
| `limits`       | none; runs last                                                                          | ACCT-003, 004, DEVICE-001 to 005, 007 to 009: they use up per-IP limits that persist across restarts |

## Where the other criteria run

- Adapter criteria (`M1-FS-*`, the registry part of `M1-AUTH-006`) run
  against the adapters in their own packages.
- `M1-DOCKER-*` and `M1-EDGE-016` (server container stopped) run in
  `deploy/docker/smoke-test.sh`.
- `M1-CLI-018` needs an API that answers 503 on demand, so it runs in
  `packages/cli` against a scripted API.
- Milestone 2 criteria marked adapter or server core, and those that need the
  server's secret or clock (`M2-SESSION-005` to `007`, `M2-TOKEN-006`,
  `M2-DEVICE-006`, `M2-SIGNIN-013`, `M2-FILES-011`), run in the packages'
  own tests. `M2-CLI-003` to `006` run in `packages/cli` (`M2-CLI-005` on
  macOS in CI). `M2-DOCKER-*` run in `deploy/docker/smoke-test.sh` and
  `deploy/docker/upgrade-test.sh`, and `M2-EDGE-007` in `packages/edge`.

`pnpm check:criteria` fails CI if any criterion has no test.

## On AWS

`deploy/aws/conformance.sh` sets `CONFORMANCE_TARGET=aws`, takes the
addresses from the stack's outputs and applies each profile to the API
function ([guide](../../deploy/aws/README.md#conformance)). Requests go to the
real hosts over HTTPS. After a finalize, delete or visibility change the next
request to a site waits out the 30-second consistency window. The criteria
that differ are listed in
[milestone 3](../../spec/milestone-3/acceptance.md#milestones-1-and-2-on-aws).

## Settings

| Variable              | Default                                             |
| --------------------- | --------------------------------------------------- |
| `CONFORMANCE_TARGET`  | `docker`; `aws` for an AWS deployment               |
| `CONFORMANCE_API_URL` | `http://api.localhost:8080/v1`                      |
| `CONFORMANCE_EDGE`    | `127.0.0.1:8080` (requests carry the Host)          |
| `CONFORMANCE_APPS`    | `apps.localhost:8080`                               |
| `CONFORMANCE_ADMIN`   | `docker compose ... exec -T server dropsite-server` |
| `CONFORMANCE_CLI`     | `packages/cli/dist/bin.js`                          |
| `CONFORMANCE_BROWSER` | unset; `1` runs the SDK criteria in Chromium        |
| `CONFORMANCE_MAILPIT` | unset; Mailpit's address runs the email criteria    |
