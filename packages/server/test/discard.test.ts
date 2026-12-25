import { describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { discardBody } from "../src/body.js";
import { testApi } from "./helpers.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A body of `chunks` chunks of 64 KiB that reports how far it was read. */
function countedBody(chunks: number) {
  const state = { pulled: 0, finished: false, cancelled: false };
  const chunk = new Uint8Array(64 * 1024).fill(120);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled === chunks) {
        state.finished = true;
        controller.close();
        return;
      }
      state.pulled++;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("refused request bodies are drained, so the connection can be reused", () => {
  test("discardBody reads a body to its end", async () => {
    const { body, state } = countedBody(20);
    discardBody(body);
    await settle();
    expect(state.finished).toBe(true);
    expect(state.cancelled).toBe(false);
  });

  test("discardBody cancels past its limit", async () => {
    const { body, state } = countedBody(100);
    discardBody(body, 128 * 1024);
    await settle();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(10);
  });

  test("a create body over 4 MiB is drained after the 413", async () => {
    const t = await testApi();
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    const { body, state } = countedBody(80);
    const res = await t.app.request("/v1/sites/my-site/deploys", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${t.ana.token}`,
        "Content-Type": "application/json",
      },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    await settle();
    expect(state.finished).toBe(true);
  });

  test("an upload longer than its size is drained after the 422", async () => {
    const t = await testApi();
    await t.call("POST", "/v1/sites", t.ana.token, { name: "my-site" });
    const created = (await (
      await t.call("POST", "/v1/sites/my-site/deploys", t.ana.token, {
        files: [{ path: "a.txt", hash: sha("abcd"), size: 4 }],
      })
    ).json()) as { uploads: Array<{ url: string }> };
    const url = new URL(created.uploads[0]!.url);
    const { body, state } = countedBody(40);
    const res = await t.app.request(url.pathname, {
      method: "PUT",
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(422);
    await settle();
    expect(state.finished).toBe(true);
  });

  test("an upload with a bad token is drained after the 403", async () => {
    const t = await testApi();
    const { body, state } = countedBody(10);
    const res = await t.app.request("/v1/uploads/whatever", {
      method: "PUT",
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(403);
    await settle();
    expect(state.finished).toBe(true);
  });
});
