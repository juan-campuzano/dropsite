/* eslint-disable @typescript-eslint/no-explicit-any */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createRealtimeWsAdapter, type RealtimeWs } from "../src/index.js";

let server: Server;
let realtime: RealtimeWs;
let url: string;

/** A ticket `ok:<topic>,<topic>` opens those topics, for the user `u`. */
const verify = (ticket: unknown) =>
  typeof ticket === "string" && ticket.startsWith("ok:")
    ? { topics: ticket.slice(3).split(","), user: "u" }
    : null;

beforeAll(async () => {
  server = createServer();
  realtime = createRealtimeWsAdapter({
    apiOrigin: "http://api.localhost:8080",
    verify,
    keepAliveMs: 50,
  });
  realtime.attach(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/realtime`;
});

afterAll(() => {
  realtime.close();
  server.close();
});

const header = (ticket: string) =>
  `header-${Buffer.from(JSON.stringify({ host: "h", Authorization: ticket })).toString("base64url")}`;

/** An open socket, and the messages it gets, `ka` apart. */
async function connect(ticket: string) {
  const socket = new WebSocket(url, ["aws-appsync-event-ws", header(ticket)]);
  const received: any[] = [];
  const waiting: Array<(message: any) => void> = [];
  let keepAlives = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.type === "ka") return void keepAlives++;
    const next = waiting.shift();
    if (next) next(message);
    else received.push(message);
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("refused")));
  });
  return {
    socket,
    keepAlives: () => keepAlives,
    send: (message: unknown) => socket.send(JSON.stringify(message)),
    next: (): Promise<any> =>
      received.length
        ? Promise.resolve(received.shift())
        : new Promise((resolve) => waiting.push(resolve)),
  };
}

const subscribe = (id: string, channel: string, ticket: string) => ({
  type: "subscribe",
  id,
  channel,
  authorization: { host: "h", Authorization: ticket },
});

test("the endpoint follows the API's origin", () => {
  expect(realtime.endpoint()).toEqual({
    url: "ws://api.localhost:8080/v1/realtime",
    host: "api.localhost:8080",
  });
});

test("a subscriber gets the events of its topics until it unsubscribes", async () => {
  const ticket = "ok:/ds/a,/ds/b";
  const client = await connect(ticket);
  client.send({ type: "connection_init" });
  expect((await client.next()).type).toBe("connection_ack");
  client.send(subscribe("s1", "/ds/a", ticket));
  expect(await client.next()).toEqual({ type: "subscribe_success", id: "s1" });
  await realtime.publish("/ds/b", { not: "mine" });
  await realtime.publish("/ds/a", { n: 1 });
  expect(await client.next()).toEqual({
    type: "data",
    id: "s1",
    event: '{"n":1}',
  });
  client.send({ type: "unsubscribe", id: "s1" });
  expect((await client.next()).type).toBe("unsubscribe_success");
  await realtime.publish("/ds/a", { n: 2 });
  client.send({ type: "unsubscribe", id: "s1" });
  expect((await client.next()).type).toBe("unsubscribe_error");
  await new Promise((r) => setTimeout(r, 120));
  expect(client.keepAlives()).toBeGreaterThan(0);
  client.socket.close();
});

test("another topic, a bad ticket and publishing are refused", async () => {
  await expect(connect("no")).rejects.toThrow("refused");
  const client = await connect("ok:/ds/a");
  client.send(subscribe("1", "/ds/b", "ok:/ds/a"));
  expect((await client.next()).type).toBe("subscribe_error");
  client.send(subscribe("2", "/ds/a", "expired"));
  expect((await client.next()).type).toBe("subscribe_error");
  client.send({
    type: "publish",
    id: "3",
    channel: "/ds/a",
    events: ["1"],
    authorization: { Authorization: "ok:/ds/a" },
  });
  expect((await client.next()).type).toBe("error");
  client.send("not an object");
  expect((await client.next()).type).toBe("error");
  client.socket.close();
});

test("a topic is subscribed once a socket, and a user's sockets are capped", async () => {
  const client = await connect("ok:/ds/a");
  client.send(subscribe("1", "/ds/a", "ok:/ds/a"));
  expect((await client.next()).type).toBe("subscribe_success");
  client.send(subscribe("2", "/ds/a", "ok:/ds/a"));
  expect((await client.next()).type).toBe("subscribe_error");
  const more = [];
  for (let i = 0; i < 25; i++)
    more.push(await connect("ok:/ds/a").catch(() => null));
  expect(more.filter(Boolean).length).toBeLessThanOrEqual(19);
  for (const other of [client, ...more]) other?.socket.close();
});
