# Deploying milestone 4

## Docker

| Change            | Detail                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Realtime          | On by default, served by the `server` container; Caddy passes the WebSocket on `/v1/realtime`                |
| AI                | Off until `DROPSITE_AI_PROVIDER` is set                                                                      |
| Compose `ai`      | Optional profile running `ollama/ollama`; the operator pulls a model and points `DROPSITE_AI_BASE_URL` at it |
| Database          | Migrations add the AI usage table and the site columns; existing sites get `ai: false`                       |
| Conformance in CI | A small fake OpenAI-compatible server stands in for the model, so CI calls no real model and costs nothing   |

## AWS

| Change                 | Detail                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| AppSync Events API     | New in the `Dropsite` stack, with namespace `ds` and the ticket authorizer function                |
| API function role      | `bedrock:InvokeModelWithResponseStream` on the configured model only, and publish on the event API |
| AI settings            | `DROPSITE_AI_PROVIDER=bedrock` and `DROPSITE_AI_MODEL`, default `amazon.nova-micro-v1:0`           |
| Streaming              | The `api` distribution does not compress or cache `text/event-stream`                              |
| Scheduled cleanup task | Also deletes old AI usage rows                                                                     |

Amazon's own models need no access request; the first call enables them
([model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html)).
Anthropic models older than Claude Opus 4.7, Claude Haiku 4.5 among them, need
a one-time use case form that the account owner submits.

The function's concurrency cap (10) now also bounds AI streams: each holds one
instance for up to 50 seconds.

## Settings

| Variable                                                           | Default                            | Meaning                            |
| ------------------------------------------------------------------ | ---------------------------------- | ---------------------------------- |
| `DROPSITE_AI_PROVIDER`                                             | empty                              | `openai-compatible` or `bedrock`   |
| `DROPSITE_AI_MODEL`, `DROPSITE_AI_BASE_URL`, `DROPSITE_AI_API_KEY` | empty                              | See [adapters](ai.md#adapters)     |
| `DROPSITE_REALTIME`                                                | `on`                               | `off` disables tickets and publish |
| Quota and rate settings                                            | see [limits](limits-and-errors.md) |                                    |

## Cost

Estimates from list prices read on 27 December 2026, not from a bill.

**AI** is the only part that can cost real money. The instance cap of 500,000
tokens a day is at most 15 million a month. If all of them were output tokens:

| Model              | USD per 1M tokens, input / output | Most per month at the cap |
| ------------------ | --------------------------------- | ------------------------- |
| Amazon Nova Micro  | 0.035 / 0.14                      | about 2 USD               |
| Amazon Nova 2 Lite | 0.33 / 2.75                       | about 41 USD              |
| Claude Haiku 4.5   | 1.00 / 5.00                       | about 75 USD              |

The prices come from third-party listings
([Nova](https://mecanik.dev/en/ai-pricing/amazon-nova/),
[Haiku](https://pricepertoken.com/pricing-page/model/anthropic-claude-haiku-4.5)),
because AWS's pricing page could not be read from the environment that wrote
this spec. Check [the official page](https://aws.amazon.com/bedrock/pricing/)
before turning AI on. The AWS budget alarm of milestone 3 (5 and 10 USD)
includes Bedrock.

**Realtime**: [AppSync Events](https://aws.amazon.com/appsync/pricing/) costs
1 USD per million operations and 0.08 USD per million connection minutes,
with 250,000 operations and 600,000 minutes a month free for an account's
first 12 months. At personal scale, cents.

Channel publishes and collection reads after events go through the API, so
they use Lambda requests and keep the database awake while pages are active.

## To verify on real accounts

Added to the [milestone 3 spike](../milestone-3/aws-assumptions.md#to-verify-on-real-accounts),
which has not run yet.

| #   | Verify                                                                                   | If it fails                                                                       |
| --- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| V8  | An AI stream reaches the browser piece by piece through CloudFront and the function URL  | Give the AI route its own distribution behavior or call the function URL directly |
| V9  | The model answers in `us-east-1` with the function's role, and reports usage             | Use its inference profile                                                         |
| V10 | A browser subscribes to AppSync Events with a ticket and receives a publish from the API | Serve realtime with API Gateway WebSocket                                         |
| V11 | A 50 MiB zip with 2,000 files finalizes within the 60 second timeout                     | Lower the archive limit on AWS                                                    |
| V12 | AppSync takes a ticket of 20 subscriptions, a few KiB, as its authorization token        | Ask one ticket per subscription                                                   |
