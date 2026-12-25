# Milestone 1: deploy a folder to a subdomain

Status: **draft for review**. Code for milestone 1 is written and tested
against this specification. See [the roadmap](../../docs/roadmap.md) for scope
and exit criteria.

## What milestone 1 delivers

An operator runs `docker compose up`. A user with an access token runs
`dropsite deploy ./my-site`, and the folder is served at
`<name>.<apps-domain>`. Only the owner of a name can deploy to it, redeploys
upload only changed content, and visitors never see a half-deployed site.

## Documents

| Document                                           | Covers                                                         |
| -------------------------------------------------- | -------------------------------------------------------------- |
| [naming-and-ownership.md](naming-and-ownership.md) | Site name rules, reserved names, claiming, ownership, deletion |
| [deploy-protocol.md](deploy-protocol.md)           | Manifest, uploads, finalize, atomic switch, deploy history     |
| [edge.md](edge.md)                                 | How a request to a site is answered                            |
| [authentication.md](authentication.md)             | Personal access tokens for the API in milestone 1              |
| [cli.md](cli.md)                                   | CLI commands, files, flags, output and exit codes              |
| [limits-and-errors.md](limits-and-errors.md)       | Limits, rate limits and the error catalog                      |
| [docker.md](docker.md)                             | The reference Docker deployment and its configuration          |
| [acceptance.md](acceptance.md)                     | Acceptance criteria, one test each                             |

The HTTP API itself is defined in [`../openapi.yaml`](../openapi.yaml)
(operations marked `x-dropsite-milestone: 1`). The adapter interfaces are in
[`packages/server/src/ports.ts`](../../packages/server/src/ports.ts). Where a
document here and the OpenAPI file disagree, that is a bug in the spec: fix
both in the same change.

## Conventions

- The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.
- "Server" is the dropsite API server. "Edge" is whatever answers requests to
  `<name>.<apps-domain>` (Caddy in the Docker setup, a CloudFront Function in
  milestone 3).
- All API paths are relative to the API base URL, which ends in `/v1`
  (for example `http://api.localhost:8080/v1`).
- Times are RFC 3339 strings in UTC. Sizes are bytes. Hashes are lowercase
  hexadecimal SHA-256 digests (64 characters).
- Acceptance criteria IDs have the form `M1-<AREA>-<NNN>`. A test covering a
  criterion starts its title with the ID, for example
  `test("M1-DEPLOY-004 unchanged files are not uploaded again", ...)`.

## Glossary

| Term        | Meaning                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------- |
| Site        | A claimed name and the files served under `<name>.<apps-domain>`.                                   |
| Owner       | The user who claimed the site. The only user who can deploy to it or delete it in milestone 1.      |
| Apps domain | The domain under which sites are served, for example `apps.localhost` or `apps.juan-campuzano.dev`. |
| Deploy      | One attempt to replace a site's files with a new set, described by a manifest.                      |
| Manifest    | The full list of files (`path`, `hash`, `size`) a deploy should make live.                          |
| Blob        | The content of a file, identified by its hash. Several paths can share one blob.                    |
| Live deploy | The finalized deploy whose files the edge currently serves for a site.                              |
| Operator    | The person running a dropsite instance. Creates users and tokens and sets limits.                   |
