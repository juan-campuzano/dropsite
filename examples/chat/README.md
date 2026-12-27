# Chat

A group chat for a private site: invited people sign in and write, everyone
sees new messages without reloading, and anyone can ask an AI model. Plain
HTML and JavaScript with the dropsite SDK, no build step.

```sh
dropsite deploy examples/chat --site team-chat     # new sites are private
dropsite invite --site team-chat ben@example.com
dropsite ai enable --site team-chat                # for the Ask AI button
```

How it works (see `app.js`):

- Each message is a document in the `messages` collection, so the history
  stays. `messages.subscribe` shows new ones as they are written.
- "Is typing" goes over the `typing` realtime channel, which keeps nothing.
- "Ask AI" sends the question, streams `ai.chat` and saves the answer as a
  message. It needs an instance with an AI provider.

The sender's name is part of the document, written by the page, so someone
calling the API directly could sign a message with another name, "AI"
included. The
document's `ownerId` is set by the server.

`dropsite deploy` publishes every file in this folder, this README included.
