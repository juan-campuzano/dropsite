/**
 * Realtime for a single server process: the subscriber's half of the AppSync
 * Events WebSocket protocol on `/v1/realtime`, with subscriptions kept in
 * memory (spec/milestone-4/realtime.md#wire-protocol). There is no publishing
 * over the socket.
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { Realtime } from "@dropsite/server";
import { WebSocketServer, type WebSocket } from "ws";

export const REALTIME_PATH = "/v1/realtime";
const PROTOCOL = "aws-appsync-event-ws";
/** A ticket for 20 subscriptions is a few KiB; nothing else comes close. */
const MAX_MESSAGE_BYTES = 32 * 1024;
const MAX_SUBSCRIPTIONS = 100;
/** A client that reads this far behind is dropped. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const KEEP_ALIVE_MS = 60_000;
const ID_PATTERN = /^[a-zA-Z0-9_+-]{1,128}$/;

export interface RealtimeWsOptions {
  /** The API's origin, such as `https://api.example.com`. */
  apiOrigin: string;
  /** The topics a ticket opens, or null when it is not valid now. */
  verify(ticket: unknown): string[] | null;
  keepAliveMs?: number;
}

export interface RealtimeWs extends Realtime {
  /** Accepts subscribers on `server`, the API's own HTTP server. */
  attach(server: Server): void;
  close(): void;
}

interface Client {
  /** The topic of each subscription id. */
  subscriptions: Map<string, string>;
  alive: boolean;
}

type Message = Record<string, unknown>;

const isObject = (value: unknown): value is Message =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The ticket in the `header-<base64url>` subprotocol, if there is one. */
function connectionTicket(protocols: string[]): unknown {
  const header = protocols.find((p) => p.startsWith("header-"));
  if (!header) return undefined;
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(header.slice("header-".length), "base64url").toString("utf8"),
    );
    return isObject(decoded) ? decoded.Authorization : undefined;
  } catch {
    return undefined;
  }
}

function refuse(socket: Duplex, status: string): void {
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

export function createRealtimeWsAdapter(
  options: RealtimeWsOptions,
): RealtimeWs {
  const origin = new URL(options.apiOrigin);
  const clients = new Map<WebSocket, Client>();
  /** Who is subscribed to each topic, by socket, then by subscription id. */
  const topics = new Map<string, Map<WebSocket, Set<string>>>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    handleProtocols: () => PROTOCOL,
  });

  function send(socket: WebSocket, message: Message): void {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) return socket.terminate();
    socket.send(JSON.stringify(message));
  }

  const problem = (errorType: string, message: string) => ({
    errors: [{ errorType, message }],
  });

  function unsubscribe(socket: WebSocket, client: Client, id: string) {
    const topic = client.subscriptions.get(id);
    if (topic === undefined) return false;
    client.subscriptions.delete(id);
    const subscribers = topics.get(topic)!;
    const ids = subscribers.get(socket)!;
    ids.delete(id);
    if (ids.size === 0) subscribers.delete(socket);
    if (subscribers.size === 0) topics.delete(topic);
    return true;
  }

  function subscribe(socket: WebSocket, client: Client, message: Message) {
    const { id, channel, authorization } = message;
    if (typeof id !== "string" || !ID_PATTERN.test(id))
      return send(socket, {
        type: "error",
        ...problem("BadRequestException", "subscribe needs an id."),
      });
    const fail = (errorType: string, text: string) =>
      send(socket, {
        type: "subscribe_error",
        id,
        ...problem(errorType, text),
      });
    const allowed = options.verify(
      isObject(authorization) ? authorization.Authorization : undefined,
    );
    if (typeof channel !== "string" || !allowed?.includes(channel))
      return fail("UnauthorizedException", "The ticket does not open this.");
    if (client.subscriptions.has(id))
      return fail("DuplicatedOperationException", "That id is subscribed.");
    if (client.subscriptions.size >= MAX_SUBSCRIPTIONS)
      return fail("LimitExceededException", "Too many subscriptions.");
    client.subscriptions.set(id, channel);
    let subscribers = topics.get(channel);
    if (!subscribers) topics.set(channel, (subscribers = new Map()));
    let ids = subscribers.get(socket);
    if (!ids) subscribers.set(socket, (ids = new Set()));
    ids.add(id);
    send(socket, { type: "subscribe_success", id });
  }

  function receive(socket: WebSocket, client: Client, text: string) {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      message = undefined;
    }
    if (!isObject(message))
      return send(socket, {
        type: "error",
        ...problem("BadRequestException", "Messages are JSON objects."),
      });
    switch (message.type) {
      case "connection_init":
        return send(socket, {
          type: "connection_ack",
          connectionTimeoutMs: 5 * (options.keepAliveMs ?? KEEP_ALIVE_MS),
        });
      case "subscribe":
        return subscribe(socket, client, message);
      case "unsubscribe": {
        const { id } = message;
        return send(
          socket,
          typeof id === "string" && unsubscribe(socket, client, id)
            ? { type: "unsubscribe_success", id }
            : {
                type: "unsubscribe_error",
                id,
                ...problem("UnknownOperationError", "Not subscribed."),
              },
        );
      }
      default:
        return send(socket, {
          type: "error",
          ...(typeof message.id === "string" ? { id: message.id } : {}),
          ...problem(
            "UnsupportedOperation",
            "Only subscribing is possible here; publish through the API.",
          ),
        });
    }
  }

  wss.on("connection", (socket: WebSocket) => {
    const client: Client = { subscriptions: new Map(), alive: true };
    clients.set(socket, client);
    // A bad frame or an oversized one: `ws` closes the socket itself.
    socket.on("error", () => {});
    socket.on("pong", () => (client.alive = true));
    socket.on("message", (data) => receive(socket, client, String(data)));
    socket.on("close", () => {
      for (const id of [...client.subscriptions.keys()])
        unsubscribe(socket, client, id);
      clients.delete(socket);
    });
  });

  const keepAlive = setInterval(() => {
    for (const [socket, client] of clients) {
      if (!client.alive) {
        socket.terminate();
        continue;
      }
      client.alive = false;
      socket.ping();
      send(socket, { type: "ka" });
    }
  }, options.keepAliveMs ?? KEEP_ALIVE_MS);
  keepAlive.unref();

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const path = (request.url ?? "").split("?")[0];
    if (path !== REALTIME_PATH) return refuse(socket, "404 Not Found");
    const protocols = (request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((p) => p.trim());
    if (!protocols.includes(PROTOCOL)) return refuse(socket, "400 Bad Request");
    if (!options.verify(connectionTicket(protocols)))
      return refuse(socket, "401 Unauthorized");
    wss.handleUpgrade(request, socket, head, (ws) =>
      wss.emit("connection", ws, request),
    );
  }

  return {
    endpoint: () => ({
      url: `${origin.protocol === "https:" ? "wss:" : "ws:"}//${origin.host}${REALTIME_PATH}`,
      host: origin.host,
    }),
    async publish(topic, event) {
      const subscribers = topics.get(topic);
      if (!subscribers) return;
      const data = JSON.stringify(event);
      for (const [socket, ids] of subscribers)
        for (const id of ids) send(socket, { type: "data", id, event: data });
    },
    attach(server) {
      server.on("upgrade", upgrade);
    },
    close() {
      clearInterval(keepAlive);
      for (const socket of clients.keys()) socket.terminate();
      wss.close();
    },
  };
}
