# packages/server

The dropsite API server (Hono) and the adapter interfaces (`src/ports.ts`).

Status: milestone 1 in progress. In place: settings, the error format,
request ids, `404`/`405`, the request body limit, `GET /healthz`, bearer
authentication with personal access tokens and `GET /me`. The Node.js entry
point and admin commands live in [`packages/server-node`](../server-node).

| File            | What it holds                                                    |
| --------------- | ---------------------------------------------------------------- |
| `src/app.ts`    | `createApp`: middleware, error handling, `/healthz`, `/v1` mount |
| `src/config.ts` | `loadConfig`: reads and validates the `DROPSITE_*` settings      |
| `src/errors.ts` | The error catalog and `ApiError`                                 |
| `src/body.ts`   | `readJsonBody`: JSON bodies with the 4 MiB limit                 |
| `src/logger.ts` | JSON logs that never include tokens or headers                   |
| `src/api.ts`    | `createApi`: the milestone 1 API wired to a `Registry`           |
| `src/auth.ts`   | Bearer authentication                                            |
| `src/tokens.ts` | Token format, hashing and ids                                    |
| `src/routes/`   | Route handlers                                                   |
| `src/testing/`  | `@dropsite/server/testing`: memory registry, registry contract   |
| `src/ports.ts`  | Adapter interfaces                                               |
| `src/limits.ts` | Default limits                                                   |

Settings are listed in [spec/milestone-1/docker.md](../../spec/milestone-1/docker.md)
and [limits-and-errors.md](../../spec/milestone-1/limits-and-errors.md).
