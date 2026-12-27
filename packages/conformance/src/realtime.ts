/** A subscriber of the realtime protocol (spec/milestone-4/realtime.md). */
import { expect, vi } from "vitest";
import { api } from "./api.js";

export interface Subscription {
  kind: "collection" | "channel";
  name: string;
}

export interface Ticket {
  url: string;
  host: string;
  ticket: string;
  control: string;
  subscriptions: Array<Subscription & { topics: string[] }>;
}

export async function ticket(
  site: string,
  token: string,
  subscriptions: Subscription[],
): Promise<Ticket> {
  const res = await api("POST", `/sites/${site}/realtime/tickets`, {
    token,
    body: { subscriptions },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as Ticket;
}

export const publish = (
  site: string,
  token: string | undefined,
  channel: string,
  data: unknown,
) =>
  api("POST", `/sites/${site}/channels/${channel}/messages`, {
    token,
    body: { data },
  });

/** An open socket to the ticket's URL, with every message it receives. */
export async function socket(issued: Ticket, value = issued.ticket) {
  const header = Buffer.from(
    JSON.stringify({ host: issued.host, Authorization: value }),
  ).toString("base64url");
  const ws = new WebSocket(issued.url, [
    "aws-appsync-event-ws",
    `header-${header}`,
  ]);
  const messages: any[] = [];
  ws.addEventListener("message", ({ data }) =>
    messages.push(JSON.parse(String(data))),
  );
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("refused")));
  });
  const send = (message: unknown) => ws.send(JSON.stringify(message));
  send({ type: "connection_init" });

  /** The message that answers or carries `id`. */
  const reply = (id: string) =>
    vi.waitFor(() => {
      const found = messages.find((m) => m.id === id);
      expect(found).toBeDefined();
      return found!;
    });

  return {
    ws,
    messages,
    send,
    reply,
    subscribe(id: string, channel: string, authorization = issued.ticket) {
      send({
        type: "subscribe",
        id,
        channel,
        authorization: { host: issued.host, Authorization: authorization },
      });
      return reply(id);
    },
    close: () => ws.close(),
  };
}

/** Subscribed to everything of a new ticket, and to its control topic. */
export async function subscriber(
  site: string,
  token: string,
  subscriptions: Subscription[],
) {
  const issued = await ticket(site, token, subscriptions);
  const connection = await socket(issued);
  const labels = new Map<string, string>();
  const topics = [
    ["control", issued.control],
    ...issued.subscriptions.flatMap((s) =>
      s.topics.map((topic) => [`${s.kind}:${s.name}`, topic]),
    ),
  ] as Array<[string, string]>;
  for (const [index, [label, topic]] of topics.entries()) {
    labels.set(`s${index}`, label);
    expect((await connection.subscribe(`s${index}`, topic)).type).toBe(
      "subscribe_success",
    );
  }

  /** The events received, in order. */
  const events = () =>
    connection.messages
      .filter((m) => m.type === "data")
      // AppSync may batch events in an array; realtime-ws sends one string.
      .flatMap((m) =>
        [m.event]
          .flat()
          .map((e) => ({ from: labels.get(m.id)!, event: JSON.parse(e) })),
      );

  return {
    issued,
    events,
    /** Waits until an event satisfies `match`. */
    until: (match: (event: any, from: string) => boolean) =>
      vi.waitFor(() =>
        expect(events().some((e) => match(e.event, e.from))).toBe(true),
      ),
    close: connection.close,
  };
}
