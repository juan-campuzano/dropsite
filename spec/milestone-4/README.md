# Milestone 4: AI, realtime and the mobile app

Status: **approved and implemented**. The AWS parts and the live criteria are
not yet verified on real accounts
([issue #18](https://github.com/juan-campuzano/dropsite/issues/18)). See
[the roadmap](../../docs/roadmap.md) for scope and exit criteria.

## What milestone 4 delivers

- Sites call an AI model with `dropsite.ai.chat(messages)` and stream the
  answer. No key ever reaches the browser, and every call counts against a
  daily token quota.
- Sites share live updates: `db.collection(name).subscribe(...)` and
  `realtime.channel(name)`.
- A Flutter app for Android and iOS signs in, manages sites and deploys a zip.

## Documents

| Document                                     | Covers                                                                |
| -------------------------------------------- | --------------------------------------------------------------------- |
| [ai.md](ai.md)                               | The AI proxy, the site switch, quotas, adapters and `dropsite.ai`     |
| [realtime.md](realtime.md)                   | Live collections, channels, tickets, the wire protocol and adapters   |
| [app.md](app.md)                             | Sign-in for native apps, zip deploys, the Dart client and the app     |
| [deploy.md](deploy.md)                       | Docker and AWS changes, settings, cost and what to verify on accounts |
| [limits-and-errors.md](limits-and-errors.md) | New limits, rate limits and error codes                               |
| [acceptance.md](acceptance.md)               | Acceptance criteria, one test each                                    |

The HTTP API is defined in [`../openapi.yaml`](../openapi.yaml), operations
marked `x-dropsite-milestone: 4`. Its version becomes `0.4.0` when the
milestone ships. Everything in [milestone 1](../milestone-1/),
[milestone 2](../milestone-2/) and [milestone 3](../milestone-3/) still holds
unless a document here changes it.

## Choices this spec asks you to approve

| Choice                        | Proposed                                                              | Details                              |
| ----------------------------- | --------------------------------------------------------------------- | ------------------------------------ |
| AI model on AWS               | Amazon Nova Micro, a setting the operator can change                  | [cost](deploy.md#cost)               |
| AI quotas                     | 50,000 tokens a day per user and site, 500,000 a day for the instance | [quotas](ai.md#quotas)               |
| AI on a site                  | Off until the site's owner turns it on                                | [the site switch](ai.md#site-switch) |
| Who can use AI and realtime   | Signed-in users only, also on public sites                            | [access](ai.md#access)               |
| App distribution              | Built from source; not published to the app stores                    | [distribution](app.md#distribution)  |
| New third-party dependencies  | The list below                                                        | [dependencies](#new-dependencies)    |
| Delivery order in milestone 4 | AI, then realtime, then the app                                       | [delivery order](#delivery-order)    |

## Changes from the roadmap and the design doc

| Planned                                                   | Proposed                                                            | Why                                                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A daily AI quota per user and site                        | Also a daily cap for the whole instance                             | With open sign-up, a per-user quota does not bound what the operator pays                 |
| Realtime events carry documents                           | Collection events carry only the document id; the SDK reads it back | The API and its row-level security stay the only thing that decides who sees data         |
| Subscribe token checked by the authorizer against the API | A signed ticket the authorizer verifies on its own                  | No database query per subscription, so Neon is not woken by connections                   |
| Clients publish to AppSync                                | Clients publish through the API                                     | One place checks access and rate limits, and the server stamps the sender                 |
| One realtime protocol per adapter                         | `realtime-ws` speaks a subset of the AppSync Events protocol        | The SDK has one code path, and CI tests the one AWS uses                                  |
| Dart client generated from `spec/`                        | A small hand-written client, tested against a running server in CI  | The app needs few operations; no generator or second toolchain to maintain                |
| App sign-in with a refresh token                          | An account token of kind `app` with idle expiry, like the CLI's     | It reuses token listing and revocation from milestone 2                                   |
| Return to the app by app link                             | The custom scheme `dropsite://`, with PKCE and an approval page     | App links need a verified domain per instance, and the app must work against any instance |
| Deploy from GitHub, AI-generated sites                    | Not in this milestone                                               | The roadmap makes each depend on time and on its own spec                                 |

## Changes to shared code

| Where          | Change                                                                                                      |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `AI` port      | Takes an abort signal and reports usage and why it stopped                                                  |
| `Realtime`     | `publish(topic, event)`, where the server core computes the topic                                           |
| `Registry`     | Per-day AI usage with atomic reservation, the site's `ai` switch and its realtime epoch                     |
| `SiteStorage`  | Reads an uploaded archive and stages the blobs unpacked from it                                             |
| Server core    | The `ai`, `realtime` and archive routes, app sign-in, and CORS for the new site operations                  |
| SDK            | `ai`, `realtime` and `collection.subscribe`                                                                 |
| CLI            | `dropsite ai enable`, `disable` and `usage`; `init` writes the `dropsite-ai` and `dropsite-realtime` skills |
| Consent screen | When the instance has AI: "... and to use this instance's AI as you"                                        |
| Criteria check | `scripts/check-criteria.mjs` also reads milestone 4 and Dart `*_test.dart` files                            |

## New dependencies

Added when the code is written, only if this spec is approved. Versions are
chosen then.

| Package                                                                                             | Used for                  |
| --------------------------------------------------------------------------------------------------- | ------------------------- |
| `ws`                                                                                                | WebSocket server (Docker) |
| `yauzl`                                                                                             | Reading zip archives      |
| `@aws-sdk/client-bedrock-runtime`                                                                   | `ai-bedrock`              |
| `aws4fetch` or `@smithy/signature-v4`                                                               | Signed publish to AppSync |
| Dart: `http`, `crypto`, `test`                                                                      | `dropsite_client`         |
| Flutter: `material_ui`, `flutter_web_auth_2`, `flutter_secure_storage`, `file_picker`, `qr_flutter` | The app                   |
| Docker image `ollama/ollama` (optional Compose profile `ai`)                                        | A local model             |

## Delivery order

1. AI: core, `ai-openai-compatible`, SDK, CLI, then `ai-bedrock`.
2. Realtime: core, `realtime-ws`, SDK, then `realtime-appsync`.
3. App: app sign-in and zip deploys, `dropsite_client`, then the app.

Each part is usable on its own when merged.

The AWS halves are written and unit tested without an account. Their live
criteria, and the roadmap's exit criterion "on both Docker and AWS", stay open
until milestone 3 is verified on real accounts
([issue #18](https://github.com/juan-campuzano/dropsite/issues/18)).

## Out of scope

Deploying from a GitHub repository, AI-generated sites, a web admin panel,
publishing the app to a store, push notifications, presence and message
history in channels, images or files as AI input, tool calling, and letting a
site choose the model.

## Conventions

The conventions of [milestone 1](../milestone-1/README.md#conventions) apply.
Acceptance criteria IDs have the form `M4-<AREA>-<NNN>`.
