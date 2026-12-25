# Contributing to dropsite

Thanks for your interest! The project is at the scaffolding stage, so the most
useful contributions right now are feedback on the API contract in
`spec/openapi.yaml` and on the adapter interfaces in
`packages/server/src/ports.ts`.

## Development setup

Requirements:

- Node.js 22+ and pnpm 10+ (TypeScript packages)
- Dart 3.5+ (`packages/client-dart`)
- Flutter stable (`apps/mobile`)

```sh
pnpm install
pnpm lint          # ESLint for all TypeScript packages
pnpm lint:spec     # lint spec/openapi.yaml
pnpm typecheck     # tsc --noEmit in every package that has a typecheck script
pnpm test          # Vitest in every package that has tests
```

Tests that cover an acceptance criterion start their title with its ID, for
example `test("M1-LIMIT-004 a request body over 4 MiB ...")`. See
[spec/milestone-1/acceptance.md](spec/milestone-1/acceptance.md).

Dart and Flutter:

```sh
cd packages/client-dart && dart pub get && dart analyze && dart format --set-exit-if-changed .
cd apps/mobile && flutter pub get && flutter analyze
```

## Guidelines

- **The contract comes first.** A change to the HTTP API starts as a change to
  `spec/openapi.yaml`, so every adapter and client can follow it. Behavior is
  specified per milestone in `spec/` (see [docs/roadmap.md](docs/roadmap.md)).
- **Tests follow the acceptance criteria.** A test that covers a criterion starts
  its title with the criterion's ID, for example `M1-DEPLOY-004`.
- **Adapters stay behind interfaces.** The SDK, CLI and mobile app only talk to
  the dropsite API, never to a cloud provider directly.
- **Security matters.** Anything touching tokens, cookies, per-site isolation or
  quotas needs a test and a note in the pull request.
- Keep pull requests small and focused, with a clear description of the change.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit
  messages (`feat:`, `fix:`, `docs:`, `chore:` ...).

## Reporting security issues

Please do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).
