import type {
  ConverseStreamCommand,
  ConverseStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import type { ChatEvent, ChatMessage } from "@dropsite/server";
import { expect, test } from "vitest";
import { createAiBedrockAdapter } from "../src/index.js";

/** An adapter over a Bedrock that answers `events`, and what it was sent. */
function adapter(events: object[]) {
  const sent: { input: unknown; signal: AbortSignal }[] = [];
  const ai = createAiBedrockAdapter({
    model: "amazon.nova-micro-v1:0",
    client: {
      async send(command: ConverseStreamCommand, { abortSignal }) {
        sent.push({ input: command.input, signal: abortSignal });
        return {
          $metadata: {},
          stream: (async function* () {
            yield* events as ConverseStreamOutput[];
          })(),
        };
      },
    },
  });
  return { ai, sent };
}

async function collect(events: AsyncIterable<ChatEvent>) {
  const all: ChatEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

const messages: ChatMessage[] = [
  { role: "system", content: "Be short." },
  { role: "user", content: "Hello" },
  { role: "user", content: "Are you there?" },
  { role: "assistant", content: "Yes." },
  { role: "user", content: "Good." },
];
const delta = (text: string) => ({ contentBlockDelta: { delta: { text } } });

test("M4-AI-015 messages map to ConverseStream, and its events are read back", async () => {
  const { ai, sent } = adapter([
    { messageStart: { role: "assistant" } },
    delta("Hi "),
    delta("there"),
    { contentBlockStop: {} },
    { messageStop: { stopReason: "end_turn" } },
    { metadata: { usage: { inputTokens: 12, outputTokens: 3 } } },
  ]);
  const signal = new AbortController().signal;

  expect(await collect(ai.chat(messages, { maxTokens: 64, signal }))).toEqual([
    { type: "delta", text: "Hi " },
    { type: "delta", text: "there" },
    {
      type: "end",
      finishReason: "stop",
      usage: { inputTokens: 12, outputTokens: 3 },
    },
  ]);
  expect(sent).toEqual([
    {
      signal,
      input: {
        modelId: "amazon.nova-micro-v1:0",
        system: [{ text: "Be short." }],
        messages: [
          {
            role: "user",
            content: [{ text: "Hello" }, { text: "Are you there?" }],
          },
          { role: "assistant", content: [{ text: "Yes." }] },
          { role: "user", content: [{ text: "Good." }] },
        ],
        inferenceConfig: { maxTokens: 64 },
      },
    },
  ]);
});

test("a full answer ends with length, and no usage is made up", async () => {
  const { ai } = adapter([
    delta("Hi"),
    { messageStop: { stopReason: "max_tokens" } },
  ]);
  const signal = new AbortController().signal;
  expect(await collect(ai.chat(messages, { maxTokens: 1, signal }))).toEqual([
    { type: "delta", text: "Hi" },
    { type: "end", finishReason: "length" },
  ]);
});

test("a stream that fails or stops early throws", async () => {
  const signal = new AbortController().signal;
  const chat = (events: object[]) =>
    collect(adapter(events).ai.chat(messages, { maxTokens: 64, signal }));
  await expect(chat([delta("Hi")])).rejects.toThrow("cut short");
  await expect(
    chat([{ throttlingException: new Error("Slow down.") }]),
  ).rejects.toThrow("Slow down.");
});

test("an aborted call throws", async () => {
  const abort = new AbortController();
  const { ai } = adapter([delta("a"), delta("b")]);
  const answer = ai.chat(messages, { maxTokens: 64, signal: abort.signal });
  const events = answer[Symbol.asyncIterator]();
  await events.next();
  abort.abort();
  await expect(events.next()).rejects.toThrow();
});
