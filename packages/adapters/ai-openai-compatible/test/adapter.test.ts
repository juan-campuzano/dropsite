import { describe, expect, test } from "vitest";
import { createAiOpenaiCompatibleAdapter } from "../src/index.js";

const chunk = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

/** A response whose body arrives in pieces that split lines. */
function sse(text: string, status = 200): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7)
          controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }),
    { status },
  );
}

async function run(res: Response, apiKey?: string) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const ai = createAiOpenaiCompatibleAdapter({
    baseUrl: "https://models.test/v1/",
    model: "m1",
    apiKey,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return res;
    },
  });
  const events = [];
  for await (const event of ai.chat([{ role: "user", content: "hi" }], {
    maxTokens: 5,
    signal: new AbortController().signal,
  }))
    events.push(event);
  return { events, calls };
}

describe("ai-openai-compatible", () => {
  test("M4-AI-014 sends the key only to the base URL and reads pieces, finish reason and usage", async () => {
    const { events, calls } = await run(
      sse(
        chunk({ choices: [{ delta: { role: "assistant", content: "" } }] }) +
          chunk({ choices: [{ delta: { content: "Hola " } }] }) +
          chunk({ choices: [{ delta: { content: "ñandú" } }] }) +
          chunk({ choices: [{ delta: {}, finish_reason: "length" }] }) +
          chunk({
            choices: [],
            usage: { prompt_tokens: 9, completion_tokens: 3 },
          }) +
          "data: [DONE]\n\n",
      ),
      "secret-key",
    );
    expect(events).toEqual([
      { type: "delta", text: "Hola " },
      { type: "delta", text: "ñandú" },
      {
        type: "end",
        finishReason: "length",
        usage: { inputTokens: 9, outputTokens: 3 },
      },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://models.test/v1/chat/completions");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toMatchObject({
      Authorization: "Bearer secret-key",
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      model: "m1",
      max_tokens: 5,
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  test("sends no Authorization header without a key", async () => {
    const { calls } = await run(
      sse(chunk({ choices: [{ delta: {}, finish_reason: "stop" }] })),
    );
    expect(calls[0]!.init.headers).not.toHaveProperty("Authorization");
  });

  test("fails on an error status and on an answer cut short", async () => {
    await expect(run(sse("nope", 500))).rejects.toThrow("500");
    await expect(
      run(sse(chunk({ choices: [{ delta: { content: "a" } }] }))),
    ).rejects.toThrow("cut short");
  });
});
