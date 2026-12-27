# @dropsite/sdk

The browser SDK of a site's pages: `auth`, `db`, `files`, `ai` and
`realtime`. A page without a bundler loads it from `/_ds/sdk.js`, which
defines `window.dropsite`; one with a bundler imports it. It finds its site
and the API by itself.

```sh
pnpm --filter @dropsite/sdk test
pnpm --filter @dropsite/sdk build   # dist/sdk.js, served at /_ds/sdk.js
```

See [the specification](../../spec/milestone-2/sdk.md), and for milestone 4
[AI](../../spec/milestone-4/ai.md#sdk) and
[realtime](../../spec/milestone-4/realtime.md#sdk).
