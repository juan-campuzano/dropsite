import type { AI, ChatEvent } from "@dropsite/server";

export interface OpenAiCompatibleOptions {
  /** For example `https://api.openai.com/v1` or `http://ollama:11434/v1`. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

interface Chunk {
  choices?: Array<{
    delta?: { content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

/** The `data:` payloads of a server-sent events body. */
async function* dataLines(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(chunk, { stream: true });
    const lines = buffered.split("\n");
    buffered = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  }
  if (buffered.startsWith("data:")) yield buffered.slice(5).trim();
}

/**
 * AI adapter for any OpenAI-compatible chat completions API, Ollama included
 * (spec/milestone-4/ai.md#adapters). The key is only ever sent to the base
 * URL: redirects are refused.
 */
export function createAiOpenaiCompatibleAdapter(
  options: OpenAiCompatibleOptions,
): AI {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const send = options.fetch ?? fetch;
  return {
    async *chat(messages, { maxTokens, signal }): AsyncIterable<ChatEvent> {
      const res = await send(url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          ...(options.apiKey
            ? { Authorization: `Bearer ${options.apiKey}` }
            : {}),
        },
        body: JSON.stringify({
          model: options.model,
          messages,
          max_tokens: maxTokens,
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new Error(`The AI provider answered ${res.status}.`);
      }
      let finishReason: "stop" | "length" | undefined;
      let usage: { inputTokens: number; outputTokens: number } | undefined;
      for await (const data of dataLines(res.body)) {
        if (data === "[DONE]") break;
        const chunk = JSON.parse(data) as Chunk;
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content)
          yield { type: "delta", text: choice.delta.content };
        if (choice?.finish_reason)
          finishReason = choice.finish_reason === "length" ? "length" : "stop";
        const { prompt_tokens, completion_tokens } = chunk.usage ?? {};
        if (
          typeof prompt_tokens === "number" &&
          typeof completion_tokens === "number"
        ) {
          usage = {
            inputTokens: prompt_tokens,
            outputTokens: completion_tokens,
          };
        }
      }
      if (!finishReason)
        throw new Error("The AI provider's answer was cut short.");
      yield { type: "end", finishReason, ...(usage ? { usage } : {}) };
    },
  };
}
