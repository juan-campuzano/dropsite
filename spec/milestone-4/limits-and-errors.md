# Limits and errors in milestone 4

The limits, rate limits and error format of milestones
[1](../milestone-1/limits-and-errors.md) and
[2](../milestone-2/limits-and-errors.md) still hold.

## New limits

| Limit                            | Default    | Error when exceeded          | Setting                               |
| -------------------------------- | ---------- | ---------------------------- | ------------------------------------- |
| AI tokens per user, site and day | 50,000     | `429 ai_quota_exceeded`      | `DROPSITE_AI_TOKENS_PER_USER_PER_DAY` |
| AI tokens per instance and day   | 500,000    | `429 ai_quota_exceeded`      | `DROPSITE_AI_TOKENS_PER_DAY`          |
| AI message contents per request  | 32 KiB     | `413 payload_too_large`      | not configurable                      |
| AI `maxTokens`                   | 4,096      | `400 invalid_request`        | not configurable                      |
| AI stream duration               | 50 seconds | ends with `length`           | not configurable                      |
| Channel message                  | 8 KiB      | `413 message_too_large`      | not configurable                      |
| Subscriptions per ticket         | 20         | `400 too_many_subscriptions` | not configurable                      |
| Realtime ticket lifetime         | 5 minutes  | subscribe is refused         | not configurable                      |
| App authorization code lifetime  | 60 seconds | `400 invalid_grant`          | not configurable                      |
| Zip archive size                 | 50 MiB     | `413 site_too_large`         | `DROPSITE_MAX_DEPLOY_BYTES`           |

## New rate limits

| Operation              | Default        | Key           | Setting                              |
| ---------------------- | -------------- | ------------- | ------------------------------------ |
| `ai/chat`              | 10 per minute  | user and site | `DROPSITE_RATE_AI_PER_MINUTE`        |
| Channel publish        | 300 per minute | user and site | `DROPSITE_RATE_PUBLISHES_PER_MINUTE` |
| `POST /auth/app/token` | 10 per minute  | client IP     | not configurable                     |

These calls also count toward the general limit of 600 calls a minute.

## Error catalog additions

| HTTP | Code                     | When                                                           |
| ---- | ------------------------ | -------------------------------------------------------------- |
| 400  | `invalid_archive`        | The uploaded file is not an acceptable zip.                    |
| 400  | `invalid_channel_name`   | The channel name breaks the rules.                             |
| 400  | `too_many_subscriptions` | A ticket asks for more than 20.                                |
| 400  | `invalid_grant`          | App sign-in: unknown, used or expired code, or wrong verifier. |
| 403  | `ai_not_enabled`         | The site's AI switch is off.                                   |
| 413  | `message_too_large`      | A channel message is over 8 KiB.                               |
| 429  | `ai_quota_exceeded`      | A daily AI budget has too little left.                         |
| 502  | `ai_unavailable`         | The provider failed before the first token.                    |
| 503  | `ai_not_configured`      | The instance has no AI provider.                               |
| 503  | `realtime_unavailable`   | Realtime is off or has no adapter.                             |
