# spec

The dropsite contract. The SDK, CLI, Dart client and every server adapter
follow it, and a conformance suite tests each deployment against it.

| Path                           | What it is                                                                  |
| ------------------------------ | --------------------------------------------------------------------------- |
| [`openapi.yaml`](openapi.yaml) | The HTTP API. Each operation is tagged with `x-dropsite-milestone`.         |
| [`milestone-1/`](milestone-1/) | Milestone 1: naming, deploys, edge rules, CLI, limits, acceptance.          |
| [`milestone-2/`](milestone-2/) | Milestone 2: accounts, tokens, private sites, site sign-in, db, files, SDK. |
| [`milestone-3/`](milestone-3/) | Milestone 3: the AWS adapter.                                               |
| [`milestone-4/`](milestone-4/) | Milestone 4: AI, realtime, zip deploys and the mobile app.                  |

Status: milestones 1 and 2 are implemented. Milestone 3 is implemented and not
yet verified on real accounts. The milestone 4 spec is a draft for review. See
[docs/roadmap.md](../docs/roadmap.md) for the milestone plan.

## Working with the spec

- A change to behavior starts here, in the same pull request as the code that
  implements it, or before it.
- Acceptance criteria have stable IDs (`M1-DEPLOY-004`). Do not renumber them:
  retire an ID by marking it removed and add a new one.
- Lint the OpenAPI file with `pnpm lint:spec`.
