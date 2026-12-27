/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, test } from "vitest";
import type { Realtime } from "../src/ports.js";
import { createRealtimeTickets } from "../src/realtime.js";
import { testApi, type TestApi } from "./helpers.js";

/** An adapter that records what was published. */
function recording() {
  const realtime = {
    published: [] as Array<{ topic: string; event: any }>,
    fail: false,
    endpoint: () => ({
      url: "wss://api.example.com/v1/realtime",
      host: "api.example.com",
    }),
    async publish(topic: string, event: unknown) {
      if (realtime.fail) throw new Error("publish failed");
      realtime.published.push({ topic, event });
    },
  };
  return realtime;
}

async function setup(
  realtime: Realtime | undefined,
  env: Record<string, string> = {},
): Promise<TestApi> {
  const t = await testApi({ env, realtime });
  await t.call("POST", "/v1/sites", t.ana.token, { name: "board" });
  return t;
}

const votes = { subscriptions: [{ kind: "collection", name: "votes" }] };
const cursors = { subscriptions: [{ kind: "channel", name: "cursors" }] };

const ticket = async (t: TestApi, body: unknown = votes) => {
  const res = await t.call(
    "POST",
    "/v1/sites/board/realtime/tickets",
    t.ana.token,
    body,
  );
  expect(res.status).toBe(201);
  return (await res.json()) as {
    ticket: string;
    control: string;
    expiresAt: string;
    subscriptions: Array<{ topics: string[] }>;
  };
};

const create = async (t: TestApi, visibility: "site" | "owner" = "site") => {
  const res = await t.call(
    "POST",
    "/v1/sites/board/collections/votes/documents",
    t.ana.token,
    { data: { n: 1 }, visibility },
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
};

describe("realtime", () => {
  test("a ticket holds its topics for 5 minutes, and no other", async () => {
    const t = await setup(recording());
    const issued = await ticket(t);
    const tickets = createRealtimeTickets(t.config.authSecret);
    const topics = [issued.control, ...issued.subscriptions[0]!.topics];
    expect(tickets.verify(issued.ticket, t.clock())).toMatchObject({
      topics,
      user: "usr_ana",
    });
    expect(
      topics.every((topic) => /^\/ds(\/[a-z0-9]{1,50}){2}$/.test(topic)),
    ).toBe(true);
    // Forged, cut, for another secret, and expired.
    const [head, signature] = issued.ticket.split(".") as [string, string];
    expect(tickets.verify(`${head}x.${signature}`, t.clock())).toBeNull();
    expect(tickets.verify(head, t.clock())).toBeNull();
    expect(
      createRealtimeTickets("x".repeat(40)).verify(issued.ticket, t.clock()),
    ).toBeNull();
    t.clock.advance(300);
    expect(tickets.verify(issued.ticket, t.clock())).toBeNull();
  });

  test("a write is announced with the document's id only", async () => {
    const realtime = recording();
    const t = await setup(realtime);
    const [shared, owners] = (await ticket(t)).subscriptions[0]!.topics;
    const id = await create(t);
    expect(realtime.published).toEqual([
      { topic: shared, event: { type: "created", id } },
    ]);
    realtime.published.length = 0;
    const own = await create(t, "owner");
    const path = `/v1/sites/board/collections/votes/documents/${own}`;
    await t.call("PATCH", path, t.ana.token, { data: { n: 2 } });
    await t.call("DELETE", path, t.ana.token);
    expect(realtime.published.map((p) => p.event.type)).toEqual([
      "created",
      "created",
      "updated",
      "updated",
      "deleted",
      "deleted",
    ]);
    // The owner's own topic and the site owner's view, never the shared one.
    expect(realtime.published.map((p) => p.topic)).toContain(owners);
    expect(realtime.published.map((p) => p.topic)).not.toContain(shared);
  });

  test("M4-RT-010 when publishing fails or hangs, the write still succeeds", async () => {
    const realtime = recording();
    const t = await setup(realtime);
    realtime.fail = true;
    await create(t);
    realtime.fail = false;
    realtime.publish = () => new Promise(() => {});
    await create(t);
    const res = await t.call(
      "POST",
      "/v1/sites/board/channels/cursors/messages",
      t.ana.token,
      { data: 1 },
    );
    expect(res.status).toBe(503);
  }, 10_000);

  test("a channel message carries the sender from the token", async () => {
    const realtime = recording();
    const t = await setup(realtime);
    const [topic] = (await ticket(t, cursors)).subscriptions[0]!.topics;
    const send = (body: unknown, channel = "cursors") =>
      t.call(
        "POST",
        `/v1/sites/board/channels/${channel}/messages`,
        t.ana.token,
        body,
      );
    expect((await send({ data: { x: 1 } })).status).toBe(202);
    expect(realtime.published).toEqual([
      {
        topic,
        event: {
          data: { x: 1 },
          from: { id: "usr_ana", name: "Ana" },
          at: t.clock().toISOString(),
        },
      },
    ]);
    realtime.published.length = 0;
    for (const [body, channel, status, code] of [
      [{ data: "a".repeat(8191) }, "cursors", 413, "message_too_large"],
      [{ data: 1 }, "Cursors", 400, "invalid_channel_name"],
      [{}, "cursors", 400, "invalid_request"],
      [{ data: 1, from: { id: "usr_ben" } }, "cursors", 400, "invalid_request"],
    ] as const) {
      const res = await send(body, channel);
      expect([res.status, ((await res.json()) as any).error.code]).toEqual([
        status,
        code,
      ]);
    }
    expect(realtime.published).toEqual([]);
  });

  test("losing access ends the subscriptions: new topics, and word to ask again", async () => {
    const realtime = recording();
    const t = await setup(realtime);
    await t.call("POST", "/v1/sites/board/invites", t.ana.token, {
      email: "ben@example.com",
    });
    let before = await ticket(t);
    const changes = [
      () =>
        t.call(
          "DELETE",
          "/v1/sites/board/invites/ben@example.com",
          t.ana.token,
        ),
      () =>
        t.call("PATCH", "/v1/sites/board", t.ana.token, {
          visibility: "signed-in",
        }),
    ];
    for (const change of changes) {
      realtime.published.length = 0;
      expect((await change()).status).toBeLessThan(300);
      expect(realtime.published).toEqual([
        { topic: before.control, event: { type: "resubscribe" } },
      ]);
      const after = await ticket(t);
      expect(after.control).toBe(before.control);
      expect(after.subscriptions[0]!.topics).not.toEqual(
        before.subscriptions[0]!.topics,
      );
      before = after;
    }
    // Opening to the public takes nothing from anyone.
    realtime.published.length = 0;
    await t.call("PATCH", "/v1/sites/board", t.ana.token, {
      visibility: "public",
    });
    expect(realtime.published).toEqual([]);
  });

  test("bad subscriptions are refused", async () => {
    const t = await setup(recording());
    for (const [body, code] of [
      [{ subscriptions: [] }, "invalid_request"],
      [{ subscriptions: [{ kind: "file", name: "a" }] }, "invalid_request"],
      [
        { subscriptions: [{ kind: "channel", name: "A" }] },
        "invalid_channel_name",
      ],
      [
        { subscriptions: [{ kind: "collection", name: "A" }] },
        "invalid_collection_name",
      ],
      [
        {
          subscriptions: Array.from({ length: 21 }, () => ({
            kind: "channel",
            name: "a",
          })),
        },
        "too_many_subscriptions",
      ],
    ] as const) {
      const res = await t.call(
        "POST",
        "/v1/sites/board/realtime/tickets",
        t.ana.token,
        body,
      );
      expect([res.status, ((await res.json()) as any).error.code]).toEqual([
        400,
        code,
      ]);
    }
  });

  test("without an adapter, or with realtime off, it is unavailable", async () => {
    for (const t of [
      await setup(undefined),
      await setup(recording(), { DROPSITE_REALTIME: "off" }),
    ]) {
      for (const [path, body] of [
        ["/v1/sites/board/realtime/tickets", votes],
        ["/v1/sites/board/channels/cursors/messages", { data: 1 }],
      ] as const) {
        const res = await t.call("POST", path, t.ana.token, body);
        expect(res.status).toBe(503);
      }
      await create(t);
    }
  });
});
