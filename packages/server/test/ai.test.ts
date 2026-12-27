import { describe, expect, test } from "vitest";
import type { AI, ChatEvent, ChatMessage } from "../src/ports.js";
import { testApi, type TestApi } from "./helpers.js";

const ENV = {
  DROPSITE_AI_PROVIDER: "openai-compatible",
  DROPSITE_AI_MODEL: "test-model",
  DROPSITE_AI_BASE_URL: "http://models.test/v1",
};

/** A provider that plays `script`, and records how it was called. */
function scripted(
  script: Array<ChatEvent | "fail" | "hang">,
): AI & { calls: ChatMessage[][]; aborted: number } {
  const ai = {
    calls: [] as ChatMessage[][],
    aborted: 0,
    async *chat(
      messages: ChatMessage[],
      { signal }: { maxTokens: number; signal: AbortSignal },
    ): AsyncIterable<ChatEvent> {
      ai.calls.push(messages);
      signal.addEventListener("abort", () => ai.aborted++);
      for (const step of script) {
        if (step === "fail") throw new Error("provider broke");
        if (step === "hang") {
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("abort"))),
          );
        } else yield step;
      }
    },
  };
  return ai;
}

const answer: ChatEvent[] = [
  { type: "delta", text: "Hel" },
  { type: "delta", text: "lo" },
  {
    type: "end",
    finishReason: "stop",
    usage: { inputTokens: 20, outputTokens: 2 },
  },
];
const hello = { messages: [{ role: "user", content: "hi" }] };
/** Reserved for `hello`: 2 bytes, 16 for the message, 1,024 of output. */
const HELLO_RESERVED = 2 + 16 + 1024;

async function setup(
  ai: AI | undefined,
  env: Record<string, string> = {},
): Promise<TestApi & { chat: (body?: unknown) => Promise<Response> }> {
  const t = await testApi({ env: { ...(ai ? ENV : {}), ...env }, ai });
  await t.call("POST", "/v1/sites", t.ana.token, { name: "talk" });
  await t.call("PATCH", "/v1/sites/talk", t.ana.token, { ai: true });
  return Object.assign(t, {
    chat: (body: unknown = hello) =>
      t.call("POST", "/v1/sites/talk/ai/chat", t.ana.token, body),
  });
}

const used = async (t: TestApi) =>
  (await (
    await t.call("GET", "/v1/sites/talk/ai/usage", t.ana.token)
  ).json()) as { used: number; enabled: boolean; siteUsed?: number };

const events = (text: string) =>
  [...text.matchAll(/^event: (\w+)\ndata: (.*)$/gm)].map(
    ([, event, data]) => [event, JSON.parse(data!)] as const,
  );

describe("AI proxy", () => {
  test("streams the pieces, then one done with the usage", async () => {
    const t = await setup(scripted(answer));
    const res = await t.chat();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(events(await res.text())).toEqual([
      ["delta", { text: "Hel" }],
      ["delta", { text: "lo" }],
      [
        "done",
        {
          finishReason: "stop",
          usage: { inputTokens: 20, outputTokens: 2 },
          remainingTokens: 49_978,
        },
      ],
    ]);
    expect(await used(t)).toMatchObject({
      enabled: true,
      used: 22,
      siteUsed: 22,
    });
  });

  test("the reservation stays when the provider reports no usage", async () => {
    const t = await setup(
      scripted([answer[0]!, { type: "end", finishReason: "length" }]),
    );
    expect(events(await (await t.chat()).text()).at(-1)).toEqual([
      "done",
      {
        finishReason: "length",
        usage: null,
        remainingTokens: 50_000 - HELLO_RESERVED,
      },
    ]);
  });

  test("a failure before the first piece counts nothing", async () => {
    const t = await setup(scripted(["fail"]));
    const res = await t.chat();
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      error: { code: "ai_unavailable" },
    });
    expect((await used(t)).used).toBe(0);
  });

  test("a failure after it ends the stream with an error", async () => {
    const t = await setup(scripted([answer[0]!, "fail"]));
    expect(events(await (await t.chat()).text()).at(-1)![0]).toBe("error");
    expect((await used(t)).used).toBe(HELLO_RESERVED);
  });

  test("blank content and an opening by the assistant are refused", async () => {
    const t = await setup(scripted(answer));
    const user = { role: "user", content: "hi" };
    for (const messages of [
      [{ role: "user", content: "  \n" }],
      [{ role: "assistant", content: "Hello" }, user],
      [
        { role: "system", content: "Be short." },
        { role: "assistant", content: "Hello" },
        user,
      ],
    ]) {
      expect((await t.chat({ messages })).status).toBe(400);
    }
    expect((await used(t)).used).toBe(0);
  });

  test("a database failure while settling keeps the answer whole", async () => {
    const t = await setup(scripted(answer));
    t.registry.adjustAiTokens = async () => {
      throw new Error("database gone");
    };
    expect(events(await (await t.chat()).text()).at(-1)).toEqual([
      "done",
      expect.objectContaining({
        finishReason: "stop",
        remainingTokens: 50_000 - HELLO_RESERVED,
      }),
    ]);
  });

  test("a client that leaves aborts the provider and stays counted", async () => {
    const ai = scripted([answer[0]!, "hang"]);
    const t = await setup(ai);
    const reader = (await t.chat()).body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(ai.aborted).toBe(1);
    expect((await used(t)).used).toBe(HELLO_RESERVED);
  });

  test("503 without a provider, 403 while the site has AI off", async () => {
    const none = await setup(undefined);
    expect((await (await none.chat()).json()) as object).toMatchObject({
      error: { code: "ai_not_configured" },
    });
    expect((await used(none)).enabled).toBe(false);

    const t = await setup(scripted(answer));
    await t.call("PATCH", "/v1/sites/talk", t.ana.token, { ai: false });
    const res = await t.chat();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: { code: "ai_not_enabled" },
    });
  });

  test("malformed requests are refused without calling the provider", async () => {
    const ai = scripted(answer);
    const t = await setup(ai);
    for (const body of [
      {},
      { messages: [] },
      { ...hello, model: "other" },
      { ...hello, maxTokens: 4097 },
      { messages: [{ role: "assistant", content: "hi" }] },
      {
        messages: [
          { role: "user", content: "a" },
          { role: "system", content: "b" },
          { role: "user", content: "c" },
        ],
      },
      { messages: [{ role: "user", content: "" }] },
    ]) {
      expect((await t.chat(body)).status, JSON.stringify(body)).toBe(400);
    }
    const big = await t.chat({
      messages: [{ role: "user", content: "x".repeat(32 * 1024 + 1) }],
    });
    expect(big.status).toBe(413);
    expect(ai.calls).toHaveLength(0);
  });

  test("429 when the reservation does not fit a budget", async () => {
    const ai = scripted(answer);
    const t = await setup(ai, {
      DROPSITE_AI_TOKENS_PER_USER_PER_DAY: String(HELLO_RESERVED - 1),
    });
    const res = await t.chat();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(String(9 * 60 * 60));
    expect(await res.json()).toMatchObject({
      error: {
        code: "ai_quota_exceeded",
        details: {
          limit: "aiTokensPerUserPerDay",
          resetsAt: "2027-01-11T00:00:00.000Z",
        },
      },
    });
    expect(ai.calls).toHaveLength(0);
  });

  test("the eleventh call in a minute is rate limited", async () => {
    const t = await setup(scripted(answer));
    for (let i = 0; i < 10; i++) await (await t.chat()).text();
    expect((await t.chat()).status).toBe(429);
  });

  test("only signed-in callers, and account tokens only on their own site", async () => {
    const t = await setup(scripted(answer));
    await t.call("PATCH", "/v1/sites/talk", t.ana.token, {
      visibility: "public",
    });
    expect(
      (await t.call("POST", "/v1/sites/talk/ai/chat", undefined, hello)).status,
    ).toBe(401);
    expect((await t.call("GET", "/v1/sites/talk/ai/usage")).status).toBe(401);
    expect(
      (await t.call("POST", "/v1/sites/talk/ai/chat", t.ben.token, hello))
        .status,
    ).toBe(403);
  });
});
