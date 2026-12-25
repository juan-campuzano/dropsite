# Roadmap

dropsite is built **spec first**: every milestone starts with a written
specification (HTTP API in `spec/openapi.yaml`, adapter interfaces in
`packages/server/src/ports.ts`, CLI behavior and acceptance criteria in
`spec/`), and code is written and tested against it. A milestone is done when
its acceptance criteria pass in CI, not when the code "looks finished".

There are four milestones. Each one ends with something usable, and each one
reuses the contract laid down by the previous ones instead of replacing it.

| Milestone | Outcome                                                         | Spec                                     |
| --------- | --------------------------------------------------------------- | ---------------------------------------- |
| 1         | Deploy a folder to a subdomain, end to end, with Docker         | [spec/milestone-1](../spec/milestone-1/) |
| 2         | Sign-in, private sites, and `db` + `files` + `auth` in the SDK  | [spec/milestone-2](../spec/milestone-2/) |
| 3         | AWS adapter running the same contract on a real wildcard domain | Not written yet                          |
| 4         | AI proxy, realtime channels and the mobile app                  | Not written yet                          |

The spec for a milestone is written and reviewed before its code starts. Specs
for milestones 3 and 4 are intentionally left unwritten so they can absorb
what the earlier milestones teach.

## Cross-cutting decisions

- **The contract is the product.** The SDK, CLI and mobile app only talk to the
  dropsite HTTP API. Providers live behind the adapter interfaces.
- **Conformance suite.** Acceptance criteria have stable IDs (for example
  `M1-DEPLOY-004`). Tests are named after them and live in a conformance suite
  that runs against any deployment URL, so every adapter set (Docker, AWS, and
  later Cloudflare) is held to the same behavior.
- **Self-host first.** The Docker setup is the reference deployment and the
  first documented way to run dropsite. AWS is the second.
- **Spec versions follow milestones.** `spec/openapi.yaml` is `0.1.0` at the end
  of milestone 1, `0.2.0` at the end of milestone 2, and so on. Operations that
  belong to a later milestone are marked with `x-dropsite-milestone` and are not
  covered by earlier conformance runs.
- **English only** in code, docs, specs and commit messages.

## Milestone 1: deploy a folder to a subdomain (Docker)

**Goal.** On a laptop or a single VPS, `docker compose up` starts dropsite, and
`dropsite deploy ./my-site` publishes the folder at
`http://my-site.apps.localhost:8080` (or the operator's own domain). Only the
owner of a name can deploy to it.

**In scope**

- Site names: validation, reserved names, claiming, ownership, deletion with a
  cooldown before a name can be claimed by someone else.
- Deploy protocol: manifest of paths and SHA-256 hashes, uploads only for
  content the site does not already have, atomic switch to the new version,
  deploy history.
- Edge serving rules: Host to site, `index.html` for folders, `404.html`,
  redirects, headers, methods.
- API authentication with personal access tokens created by the operator.
- CLI: `login`, `logout`, `init`, `deploy`, `ls`, `rm`.
- Adapters: `storage-fs` (local file system, atomic version switch) and
  `db-postgres` for the control-plane registry (users, tokens, sites, deploys).
- Docker Compose setup: Caddy (serves site files and proxies the API), the
  dropsite server, Postgres.
- Limits and rate limits with the defaults from the design doc, configurable by
  the operator.
- The conformance suite and the acceptance criteria for all of the above.

**Out of scope** (and where it goes)

- Private and signed-in visibility, site login, per-site tokens and consent:
  milestone 2. Every site is public in milestone 1.
- Browser sign-in and the CLI device-code flow: milestone 2.
- The browser SDK (`db`, `files`, `auth`, `ai`, `realtime`): milestones 2 and 4.
- Skills and `AGENTS.md` written by `dropsite init`: milestone 2, once there is
  an SDK for them to describe.
- Automatic wildcard TLS: the Docker setup serves HTTP locally and accepts a
  certificate the operator provides. Automatic certificates come later.
- Rollback to an earlier deploy, custom domains, renaming or transferring a
  site, collaborators, `.dropsiteignore`, single-page-app fallback, admin
  suspension: after milestone 4 unless a milestone spec pulls them in.

**Exit criteria**

1. Every criterion in [`spec/milestone-1/acceptance.md`](../spec/milestone-1/acceptance.md)
   has a passing test, and the suite runs in CI against the Docker setup.
2. `spec/openapi.yaml` (version `0.1.0`) lints cleanly and matches the server:
   the conformance suite validates every response against it.
3. Following `deploy/docker/README.md` on a clean machine, a new operator gets a
   site online in under 10 minutes.
4. The design is written down in `docs/` (architecture and security pages)
   for what milestone 1 ships.

## Milestone 2: sign-in, private sites, and the SDK's `db`, `files` and `auth`

**Goal.** Sites can be private (the default), signed-in or public, and a site
can store data and files per user through the browser SDK, without its own
backend.

**In scope**

- `auth-better-auth` adapter (self-hosted Better Auth in the Docker setup):
  email and OAuth sign-in, sessions for the API host.
- CLI `login` with the device-code flow, tokens in the OS keychain. Personal
  access tokens stay for CI.
- Site visibility (`private` by default, `signed-in`, `public`), an invite list
  for private sites, and the per-site sign-in flow: PKCE, the consent screen,
  the `/_ds/callback` route, a signed HttpOnly cookie checked at the edge, and a
  short-lived per-site token for the SDK.
- Browser SDK: `auth.user()`, `db.collection(name)` with `create`, `list`,
  `get`, `update` and `delete`, `files.upload(file)`.
- Row-level isolation by `site_id` and `owner_id`, tested for every table.
- Quotas: documents per site, document size, writes per minute, upload sizes.
- `dropsite init` writes the SDK script tag, skills and `AGENTS.md`.

**Out of scope:** realtime `subscribe`, AI, the AWS adapter, the mobile app.

**Exit criteria:** a private site with a sign-in screen and a voting example
that stores votes per user works on Docker; isolation tests prove a site cannot
read or write another site's data; the conformance suite covers milestones 1
and 2.

## Milestone 3: AWS adapter on `*.apps.juan-campuzano.dev`

**Goal.** The same contract runs on AWS for the maintainer's personal instance,
at about 1 to 2 USD a month plus AI usage, as costed in the design doc.

**In scope**

- `storage-s3` and the CloudFront Function edge, sharing routing logic with
  `packages/edge`. An S3 bucket with one prefix per site, read through Origin
  Access Control.
- API on Lambda (Hono) at `api.juan-campuzano.dev`.
- Database and auth: Amplify's Postgres through the Data API (`db-postgrest`)
  and Amplify's Better Auth, or the self-hosted fallbacks listed in the design
  doc if the assumptions there do not hold.
- CDK app in `deploy/aws`: bucket, distribution, ACM wildcard certificate,
  delegated `apps` Route 53 subzone, Lambda, a budget alarm, and the heartbeat
  that keeps the backend from pausing.
- A short verification spike first, for the assumptions the design doc marks
  as unconfirmed (Data API with external tokens, Better Auth features, wildcard
  alias on the CloudFront Free plan, programmatic backend resume).

**Out of scope:** AI, realtime, the mobile app, a separate domain for other
people's public sites.

**Exit criteria:** the milestone 1 and 2 conformance suites pass against the
AWS deployment; `deploy/aws/README.md` documents setup and teardown; a deploy
becomes visible within the CloudFront invalidation time, documented as the AWS
consistency window.

## Milestone 4: AI, realtime and the mobile app

**Goal.** Sites can call an AI model and share live updates, and sites can be
created and managed from a phone.

**In scope**

- `ai.chat(messages)` with streaming, behind the proxy, with a daily token
  quota per user and site. Adapters: `ai-bedrock` and `ai-openai-compatible`
  (including Ollama for Docker).
- `db.collection(...).subscribe(...)` and `realtime.channel(name)`. Adapters:
  `realtime-ws` (Docker) and `realtime-appsync` (AWS).
- Flutter app using the Dart client generated from `spec/`: sign-in through the
  system browser with PKCE, list and manage sites, deploy a zip (unpacked on
  the server), share a site with a QR code. Deploying from a GitHub repository
  and AI-generated sites follow if time allows, each with its own spec.

**Exit criteria:** AI and realtime examples run on both Docker and AWS; quota
limits are enforced and tested; the app deploys a zip and manages sites against
both deployments.

## After milestone 4

Candidates, not commitments: rollback to earlier deploys, custom domains, a
Cloudflare adapter set, an MCP server in the CLI, admin tools for reports and
suspension, and a separate domain for public sites if other people publish on
an instance.
