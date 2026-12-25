# packages/server

The dropsite API server (Hono) and the adapter interfaces (`src/ports.ts`).

Status: milestone 1 in progress. The app skeleton is in place: settings,
the error format, request ids, `404`/`405`, the request body limit and
`GET /healthz`. Routes arrive with the milestone 1 issues.

| File            | What it holds                                                    |
| --------------- | ---------------------------------------------------------------- |
| `src/app.ts`    | `createApp`: middleware, error handling, `/healthz`, `/v1` mount |
| `src/config.ts` | `loadConfig`: reads and validates the `DROPSITE_*` settings      |
| `src/errors.ts` | The error catalog and `ApiError`                                 |
| `src/body.ts`   | `readJsonBody`: JSON bodies with the 4 MiB limit                 |
| `src/logger.ts` | JSON logs that never include tokens or headers                   |
| `src/main.ts`   | Entry point of `dropsite-server`                                 |
| `src/ports.ts`  | Adapter interfaces                                               |
| `src/limits.ts` | Default limits                                                   |

Run it locally:

```sh
DROPSITE_UPLOAD_SECRET="$(openssl rand -base64 48)" pnpm --filter @dropsite/server start
curl http://localhost:3000/healthz
```

Settings are listed in [spec/milestone-1/docker.md](../../spec/milestone-1/docker.md)
and [limits-and-errors.md](../../spec/milestone-1/limits-and-errors.md). The
HTTP server listens on `PORT` (default `3000`) inside its container.
