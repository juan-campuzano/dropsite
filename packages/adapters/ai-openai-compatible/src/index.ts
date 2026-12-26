import type { AI } from "@dropsite/server";

/** AI adapter for any OpenAI-compatible API (including Ollama). Not implemented yet. */
export function createAiOpenaiCompatibleAdapter(
  _options: Record<string, unknown> = {},
): AI {
  throw new Error(
    "@dropsite/adapter-ai-openai-compatible: not implemented yet",
  );
}
