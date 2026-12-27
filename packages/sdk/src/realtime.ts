/**
 * The page's one realtime connection (spec/milestone-4/realtime.md): it asks
 * the API for tickets, subscribes over the AppSync Events WebSocket protocol,
 * and reconnects with backoff, or at once when the server says the site's
 * topics changed.
 */
import { DropsiteError } from "./errors.js";

export type SubscriptionKind = "collection" | "channel";

export interface Subscription {
  kind: SubscriptionKind;
  name: string;
}

/** What `POST /sites/{site}/realtime/tickets` answers. */
export interface Ticket {
  url: string;
  host: string;
  ticket: string;
  control: string;
  subscriptions: Array<Subscription & { topics: string[] }>;
}

export interface Listener {
  event(data: unknown): void;
  /** Subscribed again after a gap: events may have been missed. */
  reconnected(): void;
  failed(error: DropsiteError): void;
}

export interface ConnectionEnvironment {
  WebSocket: typeof WebSocket | undefined;
  ticket(subscriptions: Subscription[]): Promise<Ticket>;
  sleep(ms: number): Promise<void>;
}

const PROTOCOL = "aws-appsync-event-ws";
/** Subscriptions one ticket may hold. */
const PER_TICKET = 20;
const FIRST_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;

interface Entry extends Subscription {
  listeners: Set<Listener>;
  /** Ids of its subscriptions on the current socket; null before asking. */
  ids: string[] | null;
}

const base64url = (text: string) =>
  btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** Errors that asking again cannot fix. */
const permanent = (error: unknown) =>
  error instanceof DropsiteError &&
  (error.code === "realtime_unavailable" ||
    (error.status !== undefined &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 429));

export function createConnection(env: ConnectionEnvironment) {
  const entries = new Map<string, Entry>();
  /** The entry of each subscription id on the socket; null for control. */
  const owners = new Map<string, Entry | null>();
  /** Changes when the connection is given up, so late work is dropped. */
  let generation = 0;
  let connecting = false;
  let socket: WebSocket | null = null;
  let ready: { url: string; host: string } | null = null;
  let control = "";
  let delay = FIRST_DELAY_MS;
  /** Ids awaiting `subscribe_success`. */
  const waiting = new Set<string>();
  /** Set after a connection that had subscribed is lost. */
  let missed = false;
  let subscribed = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;

  function report(entry: Entry, error: DropsiteError): void {
    for (const listener of entry.listeners) listener.failed(error);
  }

  /** Forgets the socket and what was subscribed on it. */
  function drop(): void {
    generation++;
    clearTimeout(watchdog);
    const old = socket;
    socket = null;
    ready = null;
    connecting = false;
    owners.clear();
    waiting.clear();
    for (const entry of entries.values()) entry.ids = null;
    if (subscribed) missed = true;
    subscribed = false;
    old?.close();
  }

  function close(): void {
    entries.clear();
    drop();
    missed = false;
    delay = FIRST_DELAY_MS;
  }

  /** Connects again, after a wait that doubles from 1 to 30 seconds. */
  async function retry(now = false): Promise<void> {
    drop();
    if (entries.size === 0) return;
    const mine = generation;
    connecting = true;
    if (!now) {
      await env.sleep(delay);
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    }
    if (mine !== generation) return;
    connecting = false;
    await connect();
  }

  const send = (message: unknown) => socket?.send(JSON.stringify(message));

  function subscribe(
    topic: string,
    entry: Entry | null,
    host: string,
    ticket: string,
  ): void {
    const id = `s${++nextId}`;
    owners.set(id, entry);
    waiting.add(id);
    entry?.ids!.push(id);
    send({
      type: "subscribe",
      id,
      channel: topic,
      authorization: { host, Authorization: ticket },
    });
  }

  /** Subscribes the entries of one ticket that are still wanted. */
  function open(ticket: Ticket, host: string, list: Entry[]): void {
    for (const [index, entry] of list.entries()) {
      if (entries.get(`${entry.kind}:${entry.name}`) !== entry) continue;
      entry.ids = [];
      for (const topic of ticket.subscriptions[index]!.topics)
        subscribe(topic, entry, host, ticket.ticket);
    }
  }

  const wanted = (list: Entry[]) =>
    list.map(({ kind, name }) => ({ kind, name }));

  /** Gives up on entries no ticket will ever be issued for. */
  function refuse(list: Entry[], error: DropsiteError): void {
    for (const entry of list) {
      entries.delete(`${entry.kind}:${entry.name}`);
      report(entry, error);
    }
    if (entries.size === 0) close();
  }

  /** Adds subscriptions to an open connection. */
  async function join(list: Entry[]): Promise<void> {
    const mine = generation;
    const { host } = ready!;
    for (const entry of list) entry.ids = [];
    try {
      for (let i = 0; i < list.length; i += PER_TICKET) {
        const part = list.slice(i, i + PER_TICKET);
        const ticket = await env.ticket(wanted(part));
        if (mine !== generation) return;
        open(ticket, host, part);
      }
    } catch (error) {
      if (mine !== generation) return;
      if (permanent(error)) refuse(list, error as DropsiteError);
      else await retry();
    }
  }

  async function connect(): Promise<void> {
    if (connecting || socket || entries.size === 0) return;
    const WebSocketClass = env.WebSocket;
    const list = [...entries.values()];
    if (!WebSocketClass) {
      refuse(
        list,
        new DropsiteError(
          "realtime_unavailable",
          "This browser has no WebSocket.",
        ),
      );
      return;
    }
    connecting = true;
    const mine = generation;
    const first = list.slice(0, PER_TICKET);
    let ticket: Ticket;
    try {
      ticket = await env.ticket(wanted(first));
    } catch (error) {
      if (mine !== generation) return;
      connecting = false;
      if (permanent(error)) refuse(list, error as DropsiteError);
      else await retry();
      return;
    }
    if (mine !== generation) return;
    control = ticket.control;
    let timeout = 0;
    const current = new WebSocketClass(ticket.url, [
      PROTOCOL,
      `header-${base64url(JSON.stringify({ host: ticket.host, Authorization: ticket.ticket }))}`,
    ]);
    socket = current;
    const lost = () => {
      if (mine === generation) void retry();
    };
    /** The server sends `ka`; silence means the connection is gone. */
    const watch = () => {
      clearTimeout(watchdog);
      if (timeout) watchdog = setTimeout(lost, timeout);
    };
    current.addEventListener("open", () => send({ type: "connection_init" }));
    current.addEventListener("close", lost);
    current.addEventListener("message", (message) => {
      if (mine !== generation) return;
      watch();
      const data = JSON.parse(String(message.data)) as {
        type: string;
        id?: string;
        event?: string | string[];
        connectionTimeoutMs?: number;
      };
      switch (data.type) {
        case "connection_ack": {
          connecting = false;
          ready = { url: ticket.url, host: ticket.host };
          timeout = data.connectionTimeoutMs ?? 0;
          watch();
          subscribe(control, null, ticket.host, ticket.ticket);
          open(ticket, ticket.host, first);
          const rest = [...entries.values()].filter((e) => e.ids === null);
          if (rest.length) void join(rest);
          return;
        }
        case "subscribe_success":
          waiting.delete(data.id!);
          if (waiting.size > 0) return;
          delay = FIRST_DELAY_MS;
          subscribed = true;
          if (!missed) return;
          missed = false;
          for (const entry of entries.values())
            for (const listener of entry.listeners) listener.reconnected();
          return;
        case "subscribe_error":
          return lost();
        case "data": {
          const entry = owners.get(data.id!);
          if (entry === undefined) return;
          for (const text of [data.event!].flat()) {
            const event = JSON.parse(text) as { type?: string };
            if (entry === null) {
              if (event.type === "resubscribe") void retry(true);
            } else {
              for (const listener of entry.listeners) listener.event(event);
            }
          }
        }
      }
    });
  }

  return {
    /** Subscribes `listener`; the function returned unsubscribes it. */
    add(subscription: Subscription, listener: Listener): () => void {
      const key = `${subscription.kind}:${subscription.name}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = { ...subscription, listeners: new Set(), ids: null };
        entries.set(key, entry);
        const added = entry;
        // After this tick, so that subscriptions made together share a ticket.
        queueMicrotask(() => {
          if (entries.get(key) !== added || added.ids !== null) return;
          if (ready) void join([added]);
          else void connect();
        });
      }
      const current = entry;
      current.listeners.add(listener);
      return () => {
        current.listeners.delete(listener);
        if (current.listeners.size > 0 || entries.get(key) !== current) return;
        entries.delete(key);
        for (const id of current.ids ?? []) {
          owners.delete(id);
          waiting.delete(id);
          send({ type: "unsubscribe", id });
        }
        if (entries.size === 0) close();
      };
    },
    close,
  };
}
