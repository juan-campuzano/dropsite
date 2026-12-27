import {
  BedrockRuntimeClient,
  ConverseStreamCommand,
  type ConverseStreamCommandInput,
  type ConverseStreamCommandOutput,
  type Message,
} from "@aws-sdk/client-bedrock-runtime";
import type { AI, ChatEvent, ChatMessage } from "@dropsite/server";

/** The one call this adapter makes. */
export interface BedrockRuntime {
  send(
    command: ConverseStreamCommand,
    options: { abortSignal: AbortSignal },
  ): Promise<ConverseStreamCommandOutput>;
}

export interface BedrockOptions {
  /** A model or inference profile id, for example `amazon.nova-micro-v1:0`. */
  model: string;
  /** Defaults to a client with the region and role of the environment. */
  client?: BedrockRuntime;
}

/**
 * `messages` as `ConverseStream` takes them: system messages apart, and the
 * others alternating, so neighbors of one role are joined.
 */
function converseInput(
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
): ConverseStreamCommandInput {
  const system: { text: string }[] = [];
  const turns: Message[] = [];
  for (const { role, content } of messages) {
    if (role === "system") {
      system.push({ text: content });
      continue;
    }
    const last = turns.at(-1);
    if (last?.role === role) last.content!.push({ text: content });
    else turns.push({ role, content: [{ text: content }] });
  }
  return {
    modelId: model,
    messages: turns,
    ...(system.length ? { system } : {}),
    inferenceConfig: { maxTokens },
  };
}

/**
 * AI adapter for Amazon Bedrock (spec/milestone-4/ai.md#adapters). It uses
 * the IAM role it runs with, so it holds no key.
 */
export function createAiBedrockAdapter(options: BedrockOptions): AI {
  const client: BedrockRuntime = options.client ?? new BedrockRuntimeClient({});
  return {
    async *chat(messages, { maxTokens, signal }): AsyncIterable<ChatEvent> {
      const { stream } = await client.send(
        new ConverseStreamCommand(
          converseInput(options.model, messages, maxTokens),
        ),
        { abortSignal: signal },
      );
      if (!stream) throw new Error("The AI provider answered nothing.");
      let finishReason: "stop" | "length" | undefined;
      let usage: { inputTokens: number; outputTokens: number } | undefined;
      for await (const event of stream) {
        signal.throwIfAborted();
        const failure =
          event.internalServerException ??
          event.modelStreamErrorException ??
          event.serviceUnavailableException ??
          event.throttlingException ??
          event.validationException;
        if (failure) throw failure;
        const text = event.contentBlockDelta?.delta?.text;
        if (text) yield { type: "delta", text };
        const stopped = event.messageStop?.stopReason;
        if (stopped)
          finishReason =
            stopped === "max_tokens" ||
            stopped === "model_context_window_exceeded"
              ? "length"
              : "stop";
        const { inputTokens, outputTokens } = event.metadata?.usage ?? {};
        if (
          typeof inputTokens === "number" &&
          typeof outputTokens === "number"
        ) {
          usage = { inputTokens, outputTokens };
        }
      }
      if (!finishReason)
        throw new Error("The AI provider's answer was cut short.");
      yield { type: "end", finishReason, ...(usage ? { usage } : {}) };
    },
  };
}
