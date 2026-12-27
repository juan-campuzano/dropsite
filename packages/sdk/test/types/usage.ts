// Uses every member of @dropsite/sdk, type-checked by M2-SDK-012.
import {
  ai,
  auth,
  createDropsite,
  db,
  DropsiteError,
  files,
  realtime,
  type Channel,
  type ChannelMessage,
  type Collection,
  type Document,
  type DocumentList,
  type DropsiteFile,
  type FileList,
  type User,
} from "../../src/index.js";

interface Vote {
  choice: string;
  weight?: number;
}

export async function everyMember(file: File): Promise<void> {
  const user: User | null = await auth.user();
  if (user) console.log(user.id, user.name, user.email, user.image);
  await auth.signOut();
  void auth.signIn({ returnTo: "/" });

  const votes: Collection<Vote> = db.collection<Vote>("votes");
  const created: Document<Vote> = await votes.create(
    { choice: "a" },
    { visibility: "owner" },
  );
  const choice: string = created.data.choice;
  const got: Document<Vote> | null = await votes.get(created.id);
  const page: DocumentList<Vote> = await votes.list({
    limit: 10,
    order: "asc",
    owner: "me",
  });
  const next: string | undefined = page.nextCursor;
  await votes.list({ cursor: next ?? "" });
  const updated: Document<Vote> = await votes.update(created.id, {
    weight: null,
  });
  await votes.delete(updated.id);

  const uploaded: DropsiteFile = await files.upload(file, { name: "x.png" });
  const url: string | undefined = uploaded.url;
  const one: DropsiteFile | null = await files.get(uploaded.id);
  const list: FileList = await files.list({ limit: 5, owner: "me" });
  await files.delete(list.files[0]?.id ?? "");

  try {
    db.collection("Bad Name");
  } catch (error) {
    if (error instanceof DropsiteError) {
      const code: string = error.code;
      const status: number = error.status;
      const retry: number | undefined = error.retryAfter;
      const details: Record<string, unknown> | undefined = error.details;
      const requestId: string | undefined = error.requestId;
      console.log(code, status, retry, details, requestId);
    }
  }

  const custom = createDropsite({
    fetch,
    location: window.location,
    crypto: window.crypto,
  });
  await custom.auth.user();
  console.log(choice, got, url, one);
}

export async function everyAiMember(signal: AbortSignal): Promise<void> {
  const stream = ai.chat([{ role: "user", content: "Hi" }], {
    maxTokens: 10,
    signal,
  });
  for await (const piece of stream) console.log(piece.length);
  const { text, finishReason, usage } = await stream.done;
  console.log(text, finishReason, usage?.inputTokens, await stream.text());
  const today = await ai.usage();
  console.log(today.enabled, today.used, today.limit, today.resetsAt);
}

export async function everyRealtimeMember(): Promise<void> {
  const stop: () => void = db.collection<Vote>("votes").subscribe({
    onCreate: (vote) => console.log(vote.data.choice),
    onUpdate: (vote) => console.log(vote.id),
    onDelete: (id) => console.log(id),
    onReconnect: () => console.log("again"),
    onError: (error) => console.log(error),
  });
  const cursors: Channel<{ x: number }> = realtime.channel<{ x: number }>(
    "cursors",
  );
  const leave: () => void = cursors.subscribe(
    ({ data, from, at }: ChannelMessage<{ x: number }>) =>
      console.log(cursors.name, data.x, from.id, from.name, at),
  );
  await cursors.publish({ x: 1 });
  leave();
  stop();
}
