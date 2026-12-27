// Stands in for a model in the conformance run: an OpenAI-compatible chat
// completions endpoint whose behavior the last message asks for. No real
// model, no cost. Runs as the `fake-ai` Compose service (profile test-ai).
//
//   [fail]        answer 500
//   [fail-after]  one piece, then drop the connection
//   [slow]        one piece, then nothing until the caller leaves
//   [usage:N]     report N input tokens
//
// GET /seen?marker=x answers how many requests carried the marker, and how
// many of those the caller aborted.
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const requests = [];

const chunk = (res, value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
const piece = (res, content) =>
  chunk(res, { choices: [{ delta: { content } }] });

createServer(async (req, res) => {
  const url = new URL(req.url, "http://fake-ai");
  if (req.method === "GET" && url.pathname === "/seen") {
    const marker = url.searchParams.get("marker") ?? "";
    const matching = requests.filter((r) => r.text.includes(marker));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        requests: matching.length,
        aborted: matching.filter((r) => r.aborted).length,
      }),
    );
    return;
  }
  if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  let raw = "";
  for await (const part of req) raw += part;
  const { messages } = JSON.parse(raw);
  const text = messages.at(-1).content;
  const record = { text, aborted: false };
  requests.push(record);
  res.on("close", () => {
    if (!res.writableFinished) record.aborted = true;
  });

  if (text.includes("[fail]")) {
    res.writeHead(500).end();
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  piece(res, "Hello from ");
  if (text.includes("[fail-after]")) {
    await sleep(100);
    res.destroy();
    return;
  }
  if (text.includes("[slow]")) return;
  await sleep(50);
  piece(res, "the fake model.");
  chunk(res, { choices: [{ delta: {}, finish_reason: "stop" }] });
  const usage = /\[usage:(\d+)\]/.exec(text);
  chunk(res, {
    choices: [],
    usage: {
      prompt_tokens: usage ? Number(usage[1]) : 24,
      completion_tokens: 15,
    },
  });
  res.end("data: [DONE]\n\n");
}).listen(Number(process.env.PORT ?? 8090));
