# dropsite

**Drop a folder, get a site.** dropsite is a small, self-hostable platform for
publishing static sites on wildcard subdomains, with a tiny browser SDK that
gives every site a database, file uploads, realtime channels, auth and an AI
proxy, without each site running its own backend.

> **Status:** early scaffold. Nothing here works yet; the layout and the API
> contract are being laid down first.

## Inspiration

dropsite is inspired by [Quick](https://shopify.engineering/quick), Shopify's
internal hosting tool, where every site is a folder in a bucket, served by
subdomain, with a small shared set of APIs. dropsite is an independent project,
not affiliated with Shopify. It adapts the idea to the public internet, where
there is no identity-aware proxy in front of everything:

- Sites are **private by default**, with per-site visibility (private, signed-in, public).
- Each site gets **its own scoped token** after an explicit consent step, never the dashboard session.
- Names are claimed, and only the owner can deploy.
- Quotas and rate limits on writes, uploads and AI usage.

## How it fits together

```
   browser ──► edge (CDN + edge function: Host → sites/<name>/) ──► object storage
      │
      └──► SDK ──► API server (Hono) ──► adapters: storage · database · auth · realtime · AI
CLI / mobile app ──────────┘
```

The product is a **stable contract** (SDK, HTTP API, CLI) described in
[`spec/openapi.yaml`](spec/openapi.yaml), with **provider adapters** behind it.
The same contract can run on AWS, on a single VPS with Docker, and later on
Cloudflare.

## SDK at a glance (planned)

```js
const votes = dropsite.db.collection("votes");
await votes.create({ option: "tabs" });
votes.subscribe({ onCreate: (doc) => render(doc) });

const { url } = await dropsite.files.upload(file);
const reply = await dropsite.ai.chat([{ role: "user", content: "Hi!" }]);
const me = await dropsite.auth.user();
```

## CLI at a glance (planned)

```sh
dropsite login          # device-code login, token stored in the OS keychain
dropsite init my-site   # claim the name, write index.html, skills and AGENTS.md
dropsite deploy ./dist  # upload only changed files through signed URLs
dropsite ls             # list your sites
dropsite rm my-site     # delete a site
```

## Repository layout

```
packages/
  sdk/            browser script: db, ai, files, realtime, auth
  cli/            login, init, deploy, ls, rm (+ optional MCP server)
  client-dart/    Dart client generated from spec/, used by the mobile app
  server/         Hono core: routes, quotas, per-site tokens, adapter interfaces
  edge/           edge function (CloudFront Function; Workers / Caddy equivalents later)
  adapters/       storage-s3, storage-fs, db-postgrest, db-postgres, auth-better-auth,
                  realtime-appsync, realtime-ws, ai-bedrock, ai-openai-compatible
apps/
  mobile/         Flutter app: deploy a zip, deploy from GitHub, AI-generated site, manage sites
deploy/
  aws/            CDK: S3, CloudFront, Lambda, AppSync Events, Budgets
  docker/         Compose: Caddy with wildcard + server + Postgres
skills/           agent skills that `dropsite init` copies into a project
spec/             OpenAPI for the API and SDK types
examples/         live voting, multiplayer cursors, AI chat
docs/
```

## Roadmap

1. Hosting on wildcard subdomains + `deploy` + private sites.
2. `db` with row-level isolation and `auth.user()`.
3. `ai` with quotas.
4. `realtime` and `files`.
5. Skills, `init` and examples.
6. Mobile app: zip upload and site management first, then GitHub and AI sites.
7. Docker self-host adapter working end to end, documented first.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

---

**En español:** dropsite es una plataforma pequeña y autoalojable para publicar
sitios estáticos en subdominios, con un SDK que da a cada sitio base de datos,
archivos, tiempo real, login y un proxy de IA. Está inspirada en Quick de
Shopify. Los issues y PRs en español son bienvenidos.
