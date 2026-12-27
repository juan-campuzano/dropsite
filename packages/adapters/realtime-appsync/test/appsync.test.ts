import { createRealtimeTickets } from "@dropsite/server";
import { expect, test } from "vitest";
import {
  createAppsyncAuthorizer,
  createRealtimeAppsyncAdapter,
} from "../src/index.js";

const SECRET = "fedcba9876543210fedcba9876543210-auth-secret";
const NOW = new Date("2027-01-10T15:00:00Z");
const exp = NOW.getTime() / 1000 + 300;

test("M4-RT-011 the authorizer accepts exactly the tickets and topics the Docker server does", () => {
  const tickets = createRealtimeTickets(SECRET);
  const ticket = tickets.sign({
    topics: ["/ds/a/b", "/ds/c/control"],
    user: "usr_1",
    exp,
  });
  const candidates = [
    ticket,
    tickets.sign({ topics: ["/ds/a/b"], user: "usr_1", exp: exp - 300 }),
    createRealtimeTickets("x".repeat(40)).sign({
      topics: ["/ds/a/b"],
      user: "usr_1",
      exp,
    }),
    `${ticket}x`,
    "ds_rt_",
    "",
    undefined,
  ];
  const authorize = createAppsyncAuthorizer({
    authSecret: SECRET,
    clock: () => NOW,
  });
  const ask = (
    token: string | undefined,
    operation: string,
    channel?: string,
  ) =>
    authorize({
      authorizationToken: token,
      requestContext: { operation, channel: channel ?? null },
    }).isAuthorized;

  for (const candidate of candidates) {
    // What the Docker server decides on: the ticket's topics, or nothing.
    const allowed = tickets.verify(candidate, NOW);
    expect(ask(candidate, "EVENT_CONNECT")).toBe(allowed !== null);
    for (const topic of ["/ds/a/b", "/ds/c/control", "/ds/a/c", "/ds/a/*"]) {
      expect(ask(candidate, "EVENT_SUBSCRIBE", topic)).toBe(
        allowed?.topics.includes(topic) ?? false,
      );
    }
    expect(ask(candidate, "EVENT_PUBLISH", "/ds/a/b")).toBe(false);
  }
  expect(ask(ticket, "EVENT_SUBSCRIBE", "/ds/a/b")).toBe(true);
});

function adapter(answer: Response) {
  const sent: Request[] = [];
  const realtime = createRealtimeAppsyncAdapter({
    httpDomain: "abc.appsync-api.us-east-1.amazonaws.com",
    realtimeDomain: "abc.appsync-realtime-api.us-east-1.amazonaws.com",
    region: "us-east-1",
    credentials: () => ({
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret",
      sessionToken: "session",
    }),
    fetch: async (input) => {
      sent.push(input as Request);
      return answer;
    },
  });
  return { realtime, sent };
}

test("a publish is signed for AppSync and carries the event as a string", async () => {
  const { realtime, sent } = adapter(
    Response.json({ successful: [{ index: 0 }], failed: [] }),
  );
  await realtime.publish("/ds/a/b", { type: "created", id: "doc_1" });
  const request = sent[0]!;
  expect(request.url).toBe(
    "https://abc.appsync-api.us-east-1.amazonaws.com/event",
  );
  expect(request.headers.get("authorization")).toContain(
    "/us-east-1/appsync/aws4_request",
  );
  expect(request.headers.get("x-amz-security-token")).toBe("session");
  expect(await request.json()).toEqual({
    channel: "/ds/a/b",
    events: ['{"type":"created","id":"doc_1"}'],
  });
  expect(realtime.endpoint()).toEqual({
    url: "wss://abc.appsync-realtime-api.us-east-1.amazonaws.com/event/realtime",
    host: "abc.appsync-api.us-east-1.amazonaws.com",
  });
});

test("a refused publish throws", async () => {
  for (const answer of [
    new Response("no", { status: 403 }),
    Response.json({ successful: [], failed: [{ index: 0 }] }),
  ]) {
    await expect(
      adapter(answer).realtime.publish("/ds/a/b", 1),
    ).rejects.toThrow("AppSync");
  }
});
