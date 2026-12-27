---
name: dropsite-ai
description: Use when a page should call an AI model with dropsite.ai, such as a chat, a summary or generated text, including turning AI on, streaming, errors and daily quotas.
---

# AI with dropsite.ai

AI is off until the site's owner turns it on:

```sh
dropsite ai enable     # or: disable
dropsite ai usage      # tokens used today
```

Only signed-in visitors can call it, also on a public site.

```js
if (!(await dropsite.auth.user())) await dropsite.auth.signIn();

const stream = dropsite.ai.chat(
  [
    { role: "system", content: "You answer in one short paragraph." },
    { role: "user", content: question.value },
  ],
  { maxTokens: 500 },
);
for await (const text of stream) output.textContent += text;
const { finishReason, usage } = await stream.done;
```

- The answer is untrusted text: show it with `textContent`, never `innerHTML`.
- Messages: 1 to 100, `system` only first, the last one `user`, 32 KiB of
  content in all. `maxTokens` is 1 to 4,096 (default 1,024).
- The page cannot choose the model; the instance's operator does.
- To stop an answer, pass `{ signal }` from an `AbortController`.
- Every call counts against a daily budget per user and site, and one for the
  whole instance. Errors are a `DropsiteError` with `code`:
  `ai_quota_exceeded` (try tomorrow), `rate_limited` (10 calls a minute),
  `ai_not_enabled`, `ai_not_configured`, `ai_unavailable`.
- Do not send a long history every time: every token of it counts.
