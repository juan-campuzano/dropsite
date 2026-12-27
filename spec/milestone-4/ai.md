# AI proxy

A site asks a model a question through the dropsite API. The provider's
credentials stay on the server, the operator chooses the model, and every call
is counted against a daily quota.

## Access

`POST /sites/{site}/ai/chat` takes a site token, or an account token of the
site's owner, as data and files operations do
([tokens](../milestone-2/tokens-and-cli-login.md#token-kinds)). There are no
anonymous calls, also on public sites: each call can cost money. The access
check of [milestone 2](../milestone-2/visibility-and-access.md#access-check)
applies on every call.

From this milestone, site tokens may also call the `ai`, `realtime` and
`channels` operations of their site, and the
[CORS rules](../milestone-2/site-sign-in.md#cors-on-the-api) of the data
operations apply to them too.

## Site switch

A site has `ai: false` until its owner turns it on with
`PATCH /sites/{site}` `{"ai": true}` or `dropsite ai enable`. A call to a site
with AI off is `403 ai_not_enabled`. An instance with no AI provider configured
answers `503 ai_not_configured` and hides nothing else.

## Request

```json
{
  "messages": [
    { "role": "system", "content": "You answer in one sentence." },
    { "role": "user", "content": "What is a static site?" }
  ],
  "maxTokens": 1024
}
```

- 1 to 100 messages. At most one `system` message, and only first. The first
  message after it and the last one are `user`. `content` is a string that is
  not blank.
- All contents together are at most 32 KiB of UTF-8
  (`413 payload_too_large`).
- `maxTokens` is 1 to 4,096, default 1,024.
- There is no `model` field. Unknown fields are `400 invalid_request`.

## Response

`200` with `Content-Type: text/event-stream` and `Cache-Control: no-store`:

```text
event: delta
data: {"text":"A static site is "}

event: delta
data: {"text":"a set of files served as they are."}

event: done
data: {"finishReason":"stop","usage":{"inputTokens":24,"outputTokens":15},"remainingTokens":49961}
```

- `finishReason` is `stop` or `length`.
- `usage` is `null` when the provider reported none before the stream ended.
- A failure before the first `delta` is a normal JSON error. After it, the
  stream ends with `event: error` and `data: {"error": {"code", "message",
"requestId"}}`.
- A stream ends with exactly one `done` or `error`. The server ends it before
  50 seconds with `finishReason: "length"`, inside the API's 60 second
  timeout on AWS.

## Quotas

Two budgets, both per UTC day:

| Budget             | Default | Setting                               |
| ------------------ | ------- | ------------------------------------- |
| One user, one site | 50,000  | `DROPSITE_AI_TOKENS_PER_USER_PER_DAY` |
| The whole instance | 500,000 | `DROPSITE_AI_TOKENS_PER_DAY`          |

Input and output tokens both count.

1. Before calling the provider, the server reserves the UTF-8 length of all
   contents, plus 16 per message, plus `maxTokens`. That is at least what the
   call can use. If either budget has less left, the call is
   `429 ai_quota_exceeded`, with `details.limit`, `details.max`,
   `details.resetsAt` and `Retry-After`.
2. The reservation is atomic, so concurrent calls cannot overdraw.
3. When the provider reports usage, the reservation is replaced by it.
4. When it does not (the client disconnected, the provider failed or reports
   none), the reservation stands. A provider failure before the first token
   releases it.

Deleting a site does not give tokens back to the instance budget.

## Usage

`GET /sites/{site}/ai/usage`, with the same tokens as `chat`:

```json
{
  "enabled": true,
  "used": 1200,
  "limit": 50000,
  "resetsAt": "2027-01-11T00:00:00Z",
  "siteUsed": 5400
}
```

`used` and `limit` are the caller's on this site. `siteUsed`, the total of all
users of the site today, is present for the site's owner with an account
token. Quota rows older than 35 days are deleted by the scheduled cleanup.

## Privacy and safety

- Messages and answers are not stored or logged. Logs hold token counts, the
  model, the site, the user and the duration.
- The answer is untrusted text. The SDK returns a string, and the skill says
  to show it with `textContent`, never as HTML.

## Adapters

```ts
interface AI {
  chat(
    messages: ChatMessage[],
    opts: { maxTokens: number; signal: AbortSignal },
  ): AsyncIterable<
    | { type: "delta"; text: string }
    | {
        type: "end";
        finishReason: "stop" | "length";
        usage?: { inputTokens: number; outputTokens: number };
      }
  >;
}
```

| Adapter                | Calls                                                                           | Settings                                                                      |
| ---------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `ai-openai-compatible` | `POST <base>/chat/completions` with `stream` and `stream_options.include_usage` | `DROPSITE_AI_BASE_URL`, `DROPSITE_AI_MODEL`, `DROPSITE_AI_API_KEY` (optional) |
| `ai-bedrock`           | Bedrock `ConverseStream`, with the function's IAM role                          | `DROPSITE_AI_MODEL`                                                           |

`DROPSITE_AI_PROVIDER` is `openai-compatible`, `bedrock` or empty (no AI).

## SDK

```js
const stream = dropsite.ai.chat([{ role: "user", content: "Hello" }]);
for await (const text of stream) output.textContent += text;
const { usage, finishReason } = await stream.done;
```

| Member                                       | Behavior                                                                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ai.chat(messages, { maxTokens?, signal? })` | Returns a stream: async iterable of text pieces, with `done` (resolves to `{ text, usage, finishReason }`) and `text()`. Errors reject with a `DropsiteError`. |
| `ai.usage()`                                 | The body of [usage](#usage).                                                                                                                                   |

Calls are never retried. Aborting the `signal` closes the connection.
