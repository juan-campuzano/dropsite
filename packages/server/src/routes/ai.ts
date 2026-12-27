/**
 * The AI proxy (spec/milestone-4/ai.md): a streaming chat completion, counted
 * against a daily quota per user and site and one for the whole instance.
 * Messages and answers are never stored or logged.
 */
import type { Context } from "hono";
import type { ApiApp, AppEnv } from "../app.js";
import { readJsonBody } from "../body.js";
import type { Config } from "../config.js";
import { isJsonObject } from "../documents.js";
import { ApiError } from "../errors.js";
import type { Logger } from "../logger.js";
import type {
  AI,
  AiUsageKey,
  ChatEvent,
  ChatMessage,
  Registry,
  User,
} from "../ports.js";
import type { RateLimiter } from "../rate-limit.js";
import { resolveSiteCaller, type SiteCaller } from "./documents.js";

export interface AiDependencies {
  config: Config;
  registry: Registry;
  clock: () => Date;
  logger: Logger;
  rateLimits: RateLimiter;
  ai?: AI;
}

/** All contents together, in UTF-8 bytes. */
export const MAX_AI_CONTENT_BYTES = 32 * 1024;
const MAX_MESSAGES = 100;
const MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_OUTPUT_TOKENS = 1024;
/** Reserved for each message, above its content, for the model's framing. */
const TOKENS_PER_MESSAGE = 16;
/** A stream ends before this, inside the API's 60 second timeout on AWS. */
export const MAX_STREAM_MS = 50_000;

function invalid(message: string, field: string): ApiError {
  return new ApiError("invalid_request", message, { details: { field } });
}

export function parseChatRequest(body: unknown): {
  messages: ChatMessage[];
  maxTokens: number;
  contentBytes: number;
} {
  if (!isJsonObject(body)) {
    throw new ApiError(
      "invalid_request",
      "The request body must be a JSON object.",
    );
  }
  for (const key of Object.keys(body)) {
    if (key !== "messages" && key !== "maxTokens")
      throw invalid(`Unknown field ${key.slice(0, 40)}.`, key.slice(0, 40));
  }
  const { messages, maxTokens = DEFAULT_OUTPUT_TOKENS } = body;
  if (
    !Array.isArray(messages) ||
    messages.length < 1 ||
    messages.length > MAX_MESSAGES
  ) {
    throw invalid(`messages must hold 1 to ${MAX_MESSAGES} items.`, "messages");
  }
  let contentBytes = 0;
  const parsed = messages.map((message: unknown, index): ChatMessage => {
    if (
      !isJsonObject(message) ||
      Object.keys(message).some((key) => key !== "role" && key !== "content")
    ) {
      throw invalid("Each message is {role, content}.", "messages");
    }
    const { role, content } = message;
    if (role !== "system" && role !== "user" && role !== "assistant")
      throw invalid("role must be system, user or assistant.", "messages");
    if (role === "system" && index !== 0)
      throw invalid("Only the first message can be system.", "messages");
    if (typeof content !== "string" || content.trim() === "")
      throw invalid("content must be a non-blank string.", "messages");
    contentBytes += Buffer.byteLength(content, "utf8");
    return { role, content };
  });
  if (parsed.at(-1)!.role !== "user")
    throw invalid("The last message must be from the user.", "messages");
  // Some providers, Bedrock among them, take no other opening.
  if (parsed.find((message) => message.role !== "system")!.role !== "user")
    throw invalid("The conversation must start with the user.", "messages");
  if (contentBytes > MAX_AI_CONTENT_BYTES) {
    throw new ApiError(
      "payload_too_large",
      `The messages hold ${contentBytes} bytes; the maximum is ${MAX_AI_CONTENT_BYTES}.`,
      {
        details: {
          limit: "maxAiContentBytes",
          max: MAX_AI_CONTENT_BYTES,
          actual: contentBytes,
        },
      },
    );
  }
  if (
    typeof maxTokens !== "number" ||
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > MAX_OUTPUT_TOKENS
  ) {
    throw invalid(`maxTokens must be 1 to ${MAX_OUTPUT_TOKENS}.`, "maxTokens");
  }
  return { messages: parsed, maxTokens, contentBytes };
}

const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/** The next midnight UTC, when the day's quotas start again. */
const resetsAt = (now: Date) =>
  new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );

function quotaExceeded(
  config: Config,
  budget: "user" | "instance",
  now: Date,
): ApiError {
  const limit = budget === "user" ? "aiTokensPerUserPerDay" : "aiTokensPerDay";
  const reset = resetsAt(now);
  return new ApiError(
    "ai_quota_exceeded",
    budget === "user"
      ? "You do not have enough AI tokens left today on this site for this call."
      : "This instance does not have enough AI tokens left today for this call.",
    {
      details: {
        limit,
        max: config.limits[limit],
        resetsAt: reset.toISOString(),
      },
      headers: {
        "Retry-After": String(
          Math.max(1, Math.ceil((reset.getTime() - now.getTime()) / 1000)),
        ),
      },
    },
  );
}

const errorName = (error: unknown) =>
  error instanceof Error ? error.name : "unknown";

const sse = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** `POST /sites/{site}/ai/chat` and `GET /sites/{site}/ai/usage`. */
export function aiRoutes(api: ApiApp, deps: AiDependencies): void {
  const { config, registry, clock, logger, rateLimits } = deps;
  const provider = config.ai ? deps.ai : undefined;

  /** A signed-in caller: AI is never anonymous, also on public sites. */
  async function caller(
    c: Context<AppEnv>,
  ): Promise<SiteCaller & { user: User }> {
    const resolved = await resolveSiteCaller(c, deps, { write: true });
    return { ...resolved, user: resolved.user! };
  }

  api.get("/sites/:site/ai/usage", async (c) => {
    const { site, user, scope } = await caller(c);
    const now = clock();
    const used = await registry.getAiUsage({
      siteId: site.id,
      userId: user.id,
      day: utcDay(now),
    });
    const token = c.get("token");
    return c.json(
      {
        enabled: provider !== undefined && site.ai,
        used: used.user,
        limit: config.limits.aiTokensPerUserPerDay,
        resetsAt: resetsAt(now).toISOString(),
        ...(scope.isSiteOwner && token.kind !== "site"
          ? { siteUsed: used.site }
          : {}),
      },
      200,
    );
  });

  api.post("/sites/:site/ai/chat", async (c) => {
    // The time limit counts from here: a database waking up takes its share.
    const arrived = performance.now();
    const { site, user } = await caller(c);
    if (!provider || !config.ai) {
      throw new ApiError(
        "ai_not_configured",
        "This instance has no AI provider configured.",
      );
    }
    if (!site.ai) {
      throw new ApiError(
        "ai_not_enabled",
        "AI is off for this site. Its owner can turn it on with `dropsite ai enable`.",
      );
    }
    await rateLimits.ai(user.id, site.id);
    const { messages, maxTokens, contentBytes } = parseChatRequest(
      await readJsonBody(c, config.limits.maxRequestBodyBytes),
    );

    const started = clock();
    const key: AiUsageKey = {
      siteId: site.id,
      userId: user.id,
      day: utcDay(started),
    };
    // At least what the call can use: a token is at least one byte.
    const reserved =
      contentBytes + TOKENS_PER_MESSAGE * messages.length + maxTokens;
    const reservation = await registry.reserveAiTokens(key, {
      tokens: reserved,
      maxUser: config.limits.aiTokensPerUserPerDay,
      maxInstance: config.limits.aiTokensPerDay,
    });
    if (reservation.kind === "over")
      throw quotaExceeded(config, reservation.budget, started);

    const model = config.ai.model;
    const requestId = c.get("requestId");
    const abort = new AbortController();
    // Set when the time limit, not the client, ends the stream.
    let outOfTime = false;
    const timer = setTimeout(
      () => {
        outOfTime = true;
        abort.abort();
      },
      Math.max(0, MAX_STREAM_MS - (performance.now() - arrived)),
    );
    const onClientGone = () => abort.abort();
    c.req.raw.signal.addEventListener("abort", onClientGone);
    const release = () => {
      clearTimeout(timer);
      c.req.raw.signal.removeEventListener("abort", onClientGone);
    };

    /** Gives the reservation back: nothing was used. */
    async function refund(): Promise<void> {
      try {
        await registry.adjustAiTokens(key, -reserved);
      } catch (error) {
        logger.error("ai_settle_failed", {
          requestId,
          error: errorName(error),
        });
      }
    }

    // The client may have left while the tokens were being reserved.
    if (c.req.raw.signal.aborted) {
      release();
      await refund();
      throw new ApiError("ai_unavailable", "The request was cancelled.");
    }

    let events: AsyncIterator<ChatEvent>;
    let first: IteratorResult<ChatEvent>;
    try {
      const answer = provider.chat(messages, {
        maxTokens,
        signal: abort.signal,
      });
      events = answer[Symbol.asyncIterator]();
      first = await events.next();
      if (first.done) throw new Error("The provider answered nothing.");
    } catch (error) {
      release();
      logger.error("ai_provider_failed", {
        requestId,
        site: site.name,
        model,
        error: errorName(error),
      });
      // Nothing came back: nothing is counted. A call cut by the time limit
      // or by the client may have been billed, so it stays counted.
      if (!abort.signal.aborted) await refund();
      throw new ApiError(
        "ai_unavailable",
        "The AI provider did not answer. Try again later.",
      );
    }

    /**
     * Replaces the reservation with what the provider reports, when it does,
     * and returns what the user has left. A database failure here must not
     * spoil an answer the user already has: the reservation stands.
     */
    async function settle(
      usage: { inputTokens: number; outputTokens: number } | undefined,
    ): Promise<number> {
      const limit = config.limits.aiTokensPerUserPerDay;
      try {
        if (usage) {
          await registry.adjustAiTokens(
            key,
            usage.inputTokens + usage.outputTokens - reserved,
          );
        }
        const used = await registry.getAiUsage(key);
        return Math.max(0, limit - used.user);
      } catch (error) {
        logger.error("ai_settle_failed", {
          requestId,
          error: errorName(error),
        });
        return Math.max(0, limit - reserved);
      }
    }

    const encoder = new TextEncoder();
    let next: IteratorResult<ChatEvent> | undefined = first;
    let finished = false;

    function finish(outcome: string, usage?: object) {
      finished = true;
      release();
      logger.info("ai_chat", {
        requestId,
        site: site.name,
        userId: user.id,
        model,
        outcome,
        ...usage,
        durationMs: clock().getTime() - started.getTime(),
      });
    }

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const send = (event: string, data: unknown) =>
          controller.enqueue(encoder.encode(sse(event, data)));
        try {
          for (;;) {
            const result = next ?? (await events.next());
            next = undefined;
            if (finished) return;
            if (result.done)
              throw new Error("The provider stream ended early.");
            const event = result.value;
            if (event.type === "delta") {
              if (event.text === "") continue;
              send("delta", { text: event.text });
              return;
            }
            const remainingTokens = await settle(event.usage);
            send("done", {
              finishReason: event.finishReason,
              usage: event.usage ?? null,
              remainingTokens,
            });
            finish(event.finishReason, event.usage);
            controller.close();
            return;
          }
        } catch (error) {
          if (finished) return;
          if (outOfTime) {
            send("done", {
              finishReason: "length",
              usage: null,
              remainingTokens: await settle(undefined),
            });
            finish("time_limit");
          } else {
            send("error", {
              error: {
                code: "ai_unavailable",
                message: "The AI provider failed while answering.",
                requestId,
              },
            });
            finish("provider_failed", { error: errorName(error) });
          }
          controller.close();
        }
      },
      // The client left: stop the provider. The reservation stays counted.
      cancel() {
        abort.abort();
        if (!finished) finish("client_gone");
      },
    });

    return c.body(stream, 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
    });
  });
}
