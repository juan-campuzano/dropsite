/** `dropsite.ai` (spec/milestone-4/ai.md#sdk). */
import { DropsiteError } from "./errors.js";
import type { ChatDone, ChatStream } from "./types.js";

function parseEvent(block: string): { event: string; data: unknown } | null {
  let event = "";
  let data = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  return event && data ? { event, data: JSON.parse(data) as unknown } : null;
}

/**
 * The stream of one chat. `open` sends the request and answers the response
 * with its events. The answer is read whether or not anyone iterates, so
 * `done` settles on its own.
 */
export function chatStream(open: () => Promise<Response>): ChatStream {
  const pieces: string[] = [];
  let settled = false;
  let failure: unknown;
  const waiting: Array<() => void> = [];
  const wake = () => {
    for (const resume of waiting.splice(0)) resume();
  };

  async function read(): Promise<ChatDone> {
    const res = await open();
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const blocks = buffered.split("\n\n");
      buffered = blocks.pop()!;
      for (const block of blocks) {
        const parsed = parseEvent(block);
        if (!parsed) continue;
        if (parsed.event === "delta") {
          pieces.push((parsed.data as { text: string }).text);
          wake();
        } else if (parsed.event === "done") {
          const { usage, finishReason } = parsed.data as ChatDone;
          return { text: pieces.join(""), usage, finishReason };
        } else if (parsed.event === "error") {
          const { error } = parsed.data as {
            error: { code: string; message: string; requestId?: string };
          };
          throw new DropsiteError(error.code, error.message, {
            status: res.status,
            requestId: error.requestId,
          });
        }
      }
    }
    throw new DropsiteError("network_error", "The answer was cut short.");
  }

  const done = read()
    .catch((error: unknown) => {
      failure =
        error instanceof DropsiteError
          ? error
          : new DropsiteError(
              "network_error",
              error instanceof Error
                ? error.message
                : "The request did not complete.",
            );
      throw failure;
    })
    .finally(() => {
      settled = true;
      wake();
    });
  // Someone who only iterates sees the error there.
  done.catch(() => {});

  return {
    done,
    text: () => done.then((result) => result.text),
    async *[Symbol.asyncIterator]() {
      for (let i = 0; ;) {
        while (i < pieces.length) yield pieces[i++]!;
        if (settled) {
          if (failure) throw failure;
          return;
        }
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
    },
  };
}
