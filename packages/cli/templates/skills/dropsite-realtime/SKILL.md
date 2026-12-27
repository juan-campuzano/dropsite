---
name: dropsite-realtime
description: Use when a page should update live without reloading, such as a chat, a shared board, cursors, presence or notifications, with dropsite.db collection subscriptions and dropsite.realtime channels.
---

# Live updates with dropsite

Both need a signed-in visitor, also on a public site.

```js
if (!(await dropsite.auth.user())) await dropsite.auth.signIn();
```

## Documents that change

```js
const votes = dropsite.db.collection("votes");
const stop = votes.subscribe({
  onCreate: (doc) => add(doc),
  onUpdate: (doc) => replace(doc),
  onDelete: (id) => remove(id),
  onReconnect: () => reload(), // events may have been missed: read again
  onError: (error) => show(error.message),
});
```

Subscribe first, then `list`, so nothing falls between the two. Events only
cover documents the visitor may read.

## Messages between visitors

For what is not worth saving: cursors, "is typing", pings.

```js
const cursors = dropsite.realtime.channel("cursors");
const leave = cursors.subscribe(({ data, from }) => move(from.id, data));
await cursors.publish({ x: 10, y: 20 });
```

- Messages are not stored, and may be lost or arrive out of order. Save what
  must survive in a collection.
- You receive your own messages too; compare `from.id` with your user's id.
- `from` comes from the server. Treat `data` as untrusted: show it with
  `textContent`, never `innerHTML`.
- At most 8 KiB per message and 300 messages a minute per user: throttle
  mouse movement (for example, one message every 100 ms).
- Names are like collection names: lowercase letters, digits, `_` and `-`,
  starting with a letter.
