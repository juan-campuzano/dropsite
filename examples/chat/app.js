// A group chat on dropsite, with an assistant anyone can ask.
//
// Messages are documents in the `messages` collection, so they are still there
// tomorrow; `subscribe` shows new ones as they are written. "Is typing" goes
// over a realtime channel, which keeps nothing.

const { auth, db, realtime, ai, DropsiteError } = window.dropsite;
const messages = db.collection("messages");
const typing = realtime.channel("typing");
const HISTORY = 100;

const $ = (id) => document.getElementById(id);
const shown = new Map();

/** Adds a message, or redraws it, keeping them in the order they were sent. */
function show(doc) {
  let item = shown.get(doc.id);
  if (!item) {
    item = document.createElement("li");
    shown.set(doc.id, item);
  }
  item.dataset.id = doc.id;
  item.dataset.at = doc.createdAt;
  const author = document.createElement("strong");
  author.textContent = doc.data.name;
  item.replaceChildren(author, ` ${doc.data.text}`);
  const list = $("messages");
  const after = [...list.children].find(
    (other) => other !== item && other.dataset.at > doc.createdAt,
  );
  list.insertBefore(item, after ?? null);
}

function remove(id) {
  shown.get(id)?.remove();
  shown.delete(id);
}

/**
 * Asks the model the question just sent, shows the answer as it arrives and
 * saves it for everyone.
 */
async function ask(question) {
  const status = $("typing");
  status.textContent = "AI: thinking…";
  try {
    const answer = ai.chat(
      [
        { role: "system", content: "Answer in at most three sentences." },
        { role: "user", content: question },
      ],
      { maxTokens: 400 },
    );
    let text = "";
    for await (const piece of answer) {
      text += piece;
      status.textContent = `AI: ${text}`;
    }
    show(await messages.create({ name: "AI", text }));
    status.textContent = "";
  } catch (error) {
    status.textContent = `The AI did not answer: ${error.message}`;
  }
}

/** The last messages, newest at the bottom. */
async function load() {
  const page = await messages.list({ limit: HISTORY, order: "desc" });
  for (const doc of page.documents.reverse()) show(doc);
}

let typingTimer;
function showTyping(name) {
  $("typing").textContent = `${name} is typing…`;
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => ($("typing").textContent = ""), 3000);
}

async function start() {
  const me = await auth.user();
  if (!me) {
    $("who").textContent = "Sign in to chat.";
    $("sign-in").hidden = false;
    $("sign-in-button").onclick = () => auth.signIn();
    return;
  }
  $("who").textContent = `Signed in as ${me.name}.`;

  // Subscribe first, then read, so that nothing falls between the two.
  messages.subscribe({
    onCreate: (doc) => {
      show(doc);
      if (doc.ownerId !== me.id) $("typing").textContent = "";
    },
    onUpdate: show,
    onDelete: remove,
    onReconnect: load,
    onError: (error) => {
      $("who").textContent = `Live updates stopped: ${error.message}`;
    },
  });
  typing.subscribe(({ from }) => {
    if (from.id !== me.id) showTyping(from.name);
  });
  await load();

  let lastPing = 0;
  $("text").oninput = () => {
    if (Date.now() - lastPing < 2000) return;
    lastPing = Date.now();
    typing.publish(true).catch(() => {});
  };
  /** Sends what is written; returns it, or null when nothing was sent. */
  async function send() {
    const text = $("text").value.trim();
    if (!text) return null;
    $("text").value = "";
    try {
      show(await messages.create({ name: me.name, text }));
      return text;
    } catch (error) {
      $("text").value = text;
      $("typing").textContent =
        error instanceof DropsiteError && error.code === "rate_limited"
          ? `Too many messages. Try again in ${error.retryAfter ?? 60} seconds.`
          : `Your message was not sent: ${error.message}`;
      return null;
    }
  }
  $("send").onsubmit = (event) => {
    event.preventDefault();
    send();
  };
  $("ask").onclick = async () => {
    const question = await send();
    if (question) await ask(question);
  };
  $("chat").hidden = false;
  document.body.dataset.ready = "true";
}

start().catch((error) => {
  $("who").textContent = `Something went wrong: ${error.message}`;
});
