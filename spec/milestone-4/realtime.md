# Realtime

Pages see changes without reloading: documents of a collection, and messages
that visitors send each other on a named channel.

## SDK

```js
const stop = dropsite.db.collection("votes").subscribe({
  onCreate: (doc) => add(doc),
  onUpdate: (doc) => replace(doc),
  onDelete: (id) => remove(id),
  onReconnect: () => reload(),
});

const cursors = dropsite.realtime.channel("cursors");
const leave = cursors.subscribe(({ data, from }) => move(from.id, data));
await cursors.publish({ x: 10, y: 20 });
```

| Member                                 | Behavior                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `collection.subscribe(handlers)`       | Returns a function that unsubscribes. Errors go to `handlers.onError`.                                              |
| `realtime.channel(name).subscribe(fn)` | Returns a function that unsubscribes. `fn` receives `{ data, from: { id, name }, at }`, also for your own messages. |
| `realtime.channel(name).publish(data)` | Any JSON value of at most 8 KiB. Resolves when the server accepted it.                                              |

Channel names follow the
[collection name rules](../milestone-2/data.md#collection-names).

One page uses one connection. When it drops, the SDK reconnects with backoff
(1 second doubling to 30), subscribes again and calls `onReconnect`: events in
between are lost, so the page reads again. `auth.signOut()` closes it.

## Delivery

At most once, without order guarantees or history. A write succeeds even if
publishing its event fails. The server publishes after the database commit and
before answering, waiting at most 2 seconds.

## Access

Realtime needs a signed-in user, also on public sites, with the same tokens as
data operations. The access check runs when a ticket is issued and on every
publish.

## Collection events

An event carries no document data:

```json
{ "type": "created", "id": "doc_..." }
```

`type` is `created`, `updated` or `deleted`. The SDK reads the document with
`get` and passes it to the handler, so
[who may read what](../milestone-2/data.md#who-may-do-what) is decided in one
place. It skips a document it cannot read, and reads once for updates of one
id that arrive while a read is in flight.

So that ids of `owner` documents do not reach others, a collection has these
topics:

| Topic of                    | Receives events of                 | Subscribed by    |
| --------------------------- | ---------------------------------- | ---------------- |
| the collection              | `site` documents                   | everyone         |
| the collection and one user | that user's `owner` documents      | that user        |
| the collection's owner view | every `owner` document of the site | the site's owner |

The site owner subscribes to the first and the last, anyone else to the first
and their own.

## Channel messages

`POST /sites/{site}/channels/{channel}/messages` with `{"data": ...}` answers
`202`. The server publishes `{"data", "from": {"id", "name"}, "at"}`, with
`from` taken from the token, so a sender cannot pose as someone else. Messages
are not stored.

## Tickets

`POST /sites/{site}/realtime/tickets`:

```json
{ "subscriptions": [{ "kind": "collection", "name": "votes" }] }
```

`201`:

```json
{
  "url": "wss://api.example.com/v1/realtime",
  "host": "api.example.com",
  "ticket": "ds_rt_...",
  "expiresAt": "2027-01-10T15:09:05Z",
  "control": "/ds/7f3a.../control",
  "subscriptions": [
    {
      "kind": "collection",
      "name": "votes",
      "topics": ["/ds/19c0.../a41b...", "/ds/19c0.../0d2e..."]
    }
  ]
}
```

- At most 20 subscriptions per ticket (`400 too_many_subscriptions`).
- The ticket is `ds_rt_<payload>.<signature>`, an HMAC-SHA256 under a key
  derived from `DROPSITE_AUTH_SECRET` (label `dropsite realtime ticket v1`).
  It lists the topics it may subscribe to and expires in 5 minutes. It only
  opens subscriptions: it cannot publish or call the API.
- Topics are opaque. A data topic is
  `/ds/<hash of site id and epoch>/<hash of kind, name and user>`, and the
  control topic is `/ds/<hash of site id>/control`, each hash the first 32 hex
  characters of a SHA-256. They fit AppSync's channel rules.

## When access is taken away

A subscription outlives the check that allowed it. Each site has a realtime
**epoch**, part of every data topic. Removing an invite, restricting
visibility, or withdrawing a consent:

1. raises the epoch,
2. publishes `{"type": "resubscribe"}` on the control topic, which does not
   change with the epoch.

From then on the server publishes only to the new topics. Each SDK asks for a
new ticket; who lost access is refused and hears nothing more. A client that
ignores the message stays on topics that no longer receive anything. Events
published during the switch can be missed, so the SDK calls `onReconnect`.

## Wire protocol

The subset of the
[AppSync Events WebSocket protocol](https://docs.aws.amazon.com/appsync/latest/eventapi/event-api-websocket-protocol.html)
that a subscriber needs:

- Connect to `url` with subprotocols `aws-appsync-event-ws` and
  `header-<base64url of {"host": host, "Authorization": ticket}>`.
- Client: `connection_init`, `subscribe` (`id`, `channel`, `authorization`),
  `unsubscribe`.
- Server: `connection_ack`, `ka` (every 60 seconds), `subscribe_success`,
  `subscribe_error`, `unsubscribe_success`, `data` (`id`, `event` as a JSON
  string), `error`.

There is no publishing over the socket.

## Adapters

```ts
interface Realtime {
  /** Where subscribers connect. */
  endpoint(): { url: string; host: string };
  publish(topic: string, event: unknown): Promise<void>;
}
```

- `realtime-ws` (Docker): the server accepts the protocol on
  `/v1/realtime` of the API host, through Caddy, verifies tickets itself and
  keeps subscriptions in memory, like the rest of the single server process.
- `realtime-appsync` (AWS): an AppSync Events API with one namespace `ds`. A
  small authorizer function verifies tickets for connect and subscribe,
  without the database. Only the API function's IAM role may publish.

With no realtime adapter configured, the ticket and publish operations answer
`503 realtime_unavailable`.
