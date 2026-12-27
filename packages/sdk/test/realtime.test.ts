/* eslint-disable @typescript-eslint/no-explicit-any */
/** The connection's reconnection and reads, over a fake socket and API. */
import { describe, expect, test, vi } from "vitest";
import { createDropsite } from "../src/index.js";

class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  sent: any[] = [];
  closed = false;
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    super();
    FakeSocket.all.push(this);
  }
  send(text: string) {
    const message = JSON.parse(text);
    this.sent.push(message);
    if (message.type === "connection_init")
      this.answer({ type: "connection_ack", connectionTimeoutMs: 300_000 });
    if (message.type === "subscribe")
      this.answer({ type: "subscribe_success", id: message.id });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.dispatchEvent(new Event("close"));
  }
  open() {
    this.dispatchEvent(new Event("open"));
  }
  answer(message: unknown) {
    queueMicrotask(() => {
      if (!this.closed)
        this.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify(message) }),
        );
    });
  }
  /** Sends `event` to the subscriber of `channel`. */
  data(channel: string, event: unknown) {
    const { id } = this.sent.find(
      (m) => m.type === "subscribe" && m.channel === channel,
    );
    this.answer({ type: "data", id, event: JSON.stringify(event) });
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function page(options: { refuse?: boolean } = {}) {
  FakeSocket.all = [];
  const reads: string[] = [];
  let tickets = 0;
  const sleeps: number[] = [];
  let version = 0;
  let release: (() => void) | undefined;
  const sdk = createDropsite({
    location: { pathname: "/", search: "", assign: () => {} },
    crypto: globalThis.crypto,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    sleep: async (ms) => void sleeps.push(ms),
    fetch: (async (input: string, init?: RequestInit) => {
      if (input === "/_ds/session")
        return json({
          site: "s",
          apiUrl: "http://api/v1",
          token: "t",
          expiresAt: null,
          user: null,
        });
      if (input.endsWith("/realtime/tickets")) {
        tickets++;
        if (options.refuse)
          return json({ error: { code: "site_access_denied" } }, 403);
        const { subscriptions } = JSON.parse(String(init!.body));
        return json(
          {
            url: "ws://api/v1/realtime",
            host: "api",
            ticket: "ds_rt_x",
            control: "/ds/c/control",
            subscriptions: subscriptions.map((s: any) => ({
              ...s,
              topics: [`/ds/${s.kind}/${s.name}`],
            })),
          },
          201,
        );
      }
      const id = input.split("/").at(-1)!;
      reads.push(id);
      const n = ++version;
      if (release === undefined)
        await new Promise<void>((resolve) => (release = resolve));
      return json({ id, data: { n } });
    }) as typeof fetch,
  });
  return {
    sdk,
    reads,
    sleeps,
    tickets: () => tickets,
    release: () => release!(),
  };
}

const socket = async (index: number) => {
  await vi.waitFor(() => expect(FakeSocket.all.length).toBe(index + 1));
  const s = FakeSocket.all[index]!;
  s.open();
  await vi.waitFor(() =>
    expect(s.sent.filter((m) => m.type === "subscribe").length).toBeGreaterThan(
      1,
    ),
  );
  return s;
};

describe("realtime connection", () => {
  test("subscriptions share a socket; updates during a read cost one more", async () => {
    const p = page();
    const seen: string[] = [];
    const stop = p.sdk.db.collection("votes").subscribe({
      onCreate: (d) => seen.push(`create ${(d.data as any).n}`),
      onUpdate: (d) => seen.push(`update ${(d.data as any).n}`),
      onDelete: (id) => seen.push(`delete ${id}`),
    });
    const messages: unknown[] = [];
    const leave = p.sdk.realtime
      .channel("cursors")
      .subscribe((m) => messages.push(m.data));
    const first = await socket(0);
    expect(first.protocols[0]).toBe("aws-appsync-event-ws");
    expect(first.protocols[1]).toMatch(/^header-[A-Za-z0-9_-]+$/);

    first.data("/ds/channel/cursors", { data: 1 });
    first.data("/ds/collection/votes", { type: "created", id: "doc_a" });
    await vi.waitFor(() => expect(p.reads).toHaveLength(1));
    first.data("/ds/collection/votes", { type: "updated", id: "doc_a" });
    first.data("/ds/collection/votes", { type: "updated", id: "doc_a" });
    await new Promise((r) => setTimeout(r, 5));
    p.release();
    await vi.waitFor(() => expect(seen).toEqual(["create 1", "update 2"]));
    expect(p.reads).toHaveLength(2);
    first.data("/ds/collection/votes", { type: "deleted", id: "doc_a" });
    await vi.waitFor(() => expect(seen.at(-1)).toBe("delete doc_a"));
    expect(messages).toEqual([1]);

    stop();
    expect(first.closed).toBe(false);
    leave();
    expect(first.closed).toBe(true);
    expect(FakeSocket.all).toHaveLength(1);
  });

  test("a lost or outdated connection is replaced, then onReconnect is called", async () => {
    const p = page();
    let reconnected = 0;
    p.sdk.db
      .collection("votes")
      .subscribe({ onReconnect: () => reconnected++ });
    const first = await socket(0);
    first.close();
    const second = await socket(1);
    await vi.waitFor(() => expect(reconnected).toBe(1));
    // A second and a bit: the wait is spread at random.
    expect(p.sleeps).toHaveLength(1);
    expect(p.sleeps[0]).toBeGreaterThanOrEqual(1000);
    expect(p.sleeps[0]).toBeLessThanOrEqual(1500);
    second.data("/ds/c/control", { type: "resubscribe" });
    await socket(2);
    await vi.waitFor(() => expect(reconnected).toBe(2));
    // Soon: the server asked for it.
    expect(p.sleeps).toHaveLength(2);
    expect(p.sleeps[1]).toBeLessThanOrEqual(2000);
    expect(second.closed).toBe(true);
  });

  test("a refused ticket ends the subscription with its error", async () => {
    const p = page({ refuse: true });
    const errors: unknown[] = [];
    p.sdk.db.collection("votes").subscribe({ onError: (e) => errors.push(e) });
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({ code: "site_access_denied" });
    expect(FakeSocket.all).toHaveLength(0);
  });

  test("data tickets are asked for after the control topic is heard", async () => {
    const p = page();
    p.sdk.db.collection("votes").subscribe({});
    const s = await socket(0);
    const types = s.sent.map((m) => m.channel ?? m.type);
    expect(types.slice(0, 2)).toEqual(["connection_init", "/ds/c/control"]);
    expect(p.tickets()).toBe(2);
  });

  test("a page over its subscription limit is told, and keeps the rest", async () => {
    const p = page();
    const errors: unknown[] = [];
    for (let i = 0; i < 60; i++)
      p.sdk.db
        .collection(`c${i}`)
        .subscribe({ onError: (e) => errors.push(e) });
    await vi.waitFor(() => expect(errors).toHaveLength(11));
    expect(errors[0]).toMatchObject({ code: "too_many_subscriptions" });
  });
});
