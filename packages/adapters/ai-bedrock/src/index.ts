import type { AI } from "@dropsite/server";

/** AI adapter for Amazon Bedrock. Not implemented yet. */
export function createAiBedrockAdapter(
  _options: Record<string, unknown> = {},
): AI {
  throw new Error("@dropsite/adapter-ai-bedrock: not implemented yet");
}
