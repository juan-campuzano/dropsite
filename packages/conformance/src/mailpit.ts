/**
 * Mailpit, the mail catcher of the Compose `mail` profile
 * (spec/milestone-2/docker.md). CONFORMANCE_MAILPIT is its HTTP address, for
 * example http://127.0.0.1:8025; without it the email criteria are skipped.
 */
export const mailpitUrl = process.env.CONFORMANCE_MAILPIT?.replace(/\/+$/, "");

interface MessageSummary {
  ID: string;
  To: Array<{ Address: string }>;
  Subject: string;
}

/** Messages sent to `email`, oldest first. */
export async function messagesTo(email: string): Promise<MessageSummary[]> {
  const res = await fetch(
    `${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`,
  );
  if (!res.ok) throw new Error(`Mailpit answered ${res.status}`);
  const body = (await res.json()) as { messages: MessageSummary[] };
  return [...body.messages].reverse();
}

/** Waits up to 10 seconds for `count` messages to `email`. */
export async function waitForMessages(
  email: string,
  count = 1,
): Promise<MessageSummary[]> {
  for (let i = 0; i < 50; i++) {
    const messages = await messagesTo(email);
    if (messages.length >= count) return messages;
    await new Promise((r) => setTimeout(r, 200));
  }
  return messagesTo(email);
}

/** The first link in a message's text. */
export async function linkIn(id: string): Promise<string> {
  const res = await fetch(`${mailpitUrl}/api/v1/message/${id}`);
  const body = (await res.json()) as { Text: string };
  const match = /https?:\/\/[^\s>"]+/.exec(body.Text);
  if (!match) throw new Error("no link in the message");
  return match[0];
}
