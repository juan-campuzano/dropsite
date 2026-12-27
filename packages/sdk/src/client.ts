import { chatStream } from "./ai.js";
import { DropsiteError } from "./errors.js";
import { createConnection, type Ticket } from "./realtime.js";
import type {
  AiUsage,
  Channel,
  ChannelMessage,
  Collection,
  CollectionHandlers,
  Document,
  DocumentList,
  Dropsite,
  DropsiteFile,
  FileList,
  Session,
} from "./types.js";

/** What the SDK needs from its surroundings; a page's `window` by default. */
export interface DropsiteEnvironment {
  fetch: typeof fetch;
  /** The page's location: read for the current path, assigned to sign in. */
  location: Pick<Location, "pathname" | "search" | "assign">;
  /** Web Crypto, for the SHA-256 of uploads. */
  crypto: Pick<Crypto, "subtle">;
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** Waits between retries. */
  sleep?: (ms: number) => Promise<void>;
  /** For realtime; the page's by default. */
  WebSocket?: typeof WebSocket;
}

const COLLECTION_NAME = /^[a-z][a-z0-9_-]{0,62}$/;
/** Delays before the retries of GET requests and the session fetch. */
const RETRY_DELAYS = [500, 1000];
/** A site token is refreshed this long before it expires. */
const REFRESH_MARGIN_MS = 60_000;

interface Request {
  method: string;
  path: string;
  body?: unknown;
}

function networkError(error: unknown): DropsiteError {
  return new DropsiteError(
    "network_error",
    error instanceof Error ? error.message : "The request did not complete.",
  );
}

/** A `DropsiteError` from an API error response. */
async function errorFrom(res: Response): Promise<DropsiteError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // not JSON
  }
  const error =
    typeof body === "object" && body !== null
      ? ((body as { error?: Record<string, unknown> }).error ?? {})
      : {};
  const retryAfterHeader = res.headers.get("retry-after");
  const retryAfter =
    retryAfterHeader !== null && /^\d+$/.test(retryAfterHeader)
      ? Number(retryAfterHeader)
      : undefined;
  return new DropsiteError(
    typeof error.code === "string" ? error.code : "http_error",
    typeof error.message === "string"
      ? error.message
      : `The request failed with status ${res.status}.`,
    {
      status: res.status,
      details:
        typeof error.details === "object" && error.details !== null
          ? (error.details as Record<string, unknown>)
          : undefined,
      requestId:
        typeof error.requestId === "string" ? error.requestId : undefined,
      retryAfter,
    },
  );
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}

const hex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/**
 * Creates an SDK bound to a site page (spec/milestone-2/sdk.md). It finds
 * its site and the API from `/_ds/session` and needs no configuration.
 */
export function createDropsite(env: DropsiteEnvironment): Dropsite {
  const now = env.now ?? (() => Date.now());
  const sleep =
    env.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const doFetch: typeof fetch = (input, init) => env.fetch(input, init);

  let session: Session | null = null;
  let pending: Promise<Session> | null = null;

  /** Runs `attempt`, retrying network errors and 5xx answers. */
  async function withRetries(
    attempt: () => Promise<Response>,
  ): Promise<Response> {
    for (let i = 0; ; i++) {
      let res: Response | null = null;
      let failure: unknown = null;
      try {
        res = await attempt();
      } catch (error) {
        failure = error;
      }
      const retryable = res === null || res.status >= 500;
      if (!retryable || i >= RETRY_DELAYS.length) {
        if (res) return res;
        throw networkError(failure);
      }
      await sleep(RETRY_DELAYS[i]!);
    }
  }

  async function fetchSession(): Promise<Session> {
    const res = await withRetries(() =>
      doFetch("/_ds/session", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      }),
    );
    if (!res.ok) throw await errorFrom(res);
    return (await res.json()) as Session;
  }

  /** The session, fetched at most once at a time and reused while its token is fresh. */
  function getSession(force = false): Promise<Session> {
    const fresh =
      session !== null &&
      (session.token === null ||
        session.expiresAt === null ||
        Date.parse(session.expiresAt) - REFRESH_MARGIN_MS > now());
    if (!force && fresh) return Promise.resolve(session!);
    if (!pending) {
      pending = fetchSession()
        .then((s) => {
          session = s;
          return s;
        })
        .finally(() => {
          pending = null;
        });
    }
    return pending;
  }

  async function send(req: Request, token: string | null, apiUrl: string) {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (req.body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = {
      method: req.method,
      headers,
      credentials: "omit",
    };
    if (req.body !== undefined) init.body = JSON.stringify(req.body);
    const attempt = () => doFetch(`${apiUrl}${req.path}`, init);
    if (req.method === "GET") return withRetries(attempt);
    try {
      return await attempt();
    } catch (error) {
      throw networkError(error);
    }
  }

  /** Calls the API with the site token, refreshing it once on 401. */
  async function api<T>(req: Request): Promise<T> {
    let s = await getSession();
    let res = await send(req, s.token, s.apiUrl);
    if (res.status === 401 && s.token) {
      s = await getSession(true);
      if (!s.token)
        throw new DropsiteError("unauthenticated", "Sign in to continue.", {
          status: 401,
        });
      res = await send(req, s.token, s.apiUrl);
    }
    if (!res.ok) throw await errorFrom(res);
    if (res.status === 204 || res.status === 202) return undefined as T;
    return (await res.json()) as T;
  }

  /** `null` for the given not-found code, the error otherwise. */
  async function orNull<T>(promise: Promise<T>, code: string) {
    try {
      return await promise;
    } catch (error) {
      if (error instanceof DropsiteError && error.code === code) return null;
      throw error;
    }
  }

  const connection = createConnection({
    get WebSocket() {
      return env.WebSocket ?? globalThis.WebSocket;
    },
    ticket: async (subscriptions) =>
      api<Ticket>({
        method: "POST",
        path: `/sites/${(await getSession()).site}/realtime/tickets`,
        body: { subscriptions },
      }),
    sleep,
  });

  /**
   * Delivers a collection's events. Events carry an id only, so the document
   * is read here, where the usual access rules apply; updates of one id that
   * arrive during a read cost one more read.
   */
  function watch<T>(
    name: string,
    get: (id: string) => Promise<Document<T> | null>,
    handlers: CollectionHandlers<T>,
  ): () => void {
    const reading = new Map<string, { again: boolean; deleted: boolean }>();
    let stopped = false;
    const deliver = (handler: () => void) => {
      if (stopped) return;
      try {
        handler();
      } catch (error) {
        handlers.onError?.(error);
      }
    };
    async function read(id: string, created: boolean): Promise<void> {
      const state = { again: false, deleted: false };
      reading.set(id, state);
      let first = created;
      try {
        do {
          state.again = false;
          const document = await get(id);
          if (state.deleted || stopped) return;
          if (!document) continue;
          const isNew = first;
          first = false;
          deliver(() =>
            isNew
              ? handlers.onCreate?.(document)
              : handlers.onUpdate?.(document),
          );
        } while (state.again);
      } catch (error) {
        deliver(() => handlers.onError?.(error));
      } finally {
        reading.delete(id);
      }
    }
    const leave = connection.add(
      { kind: "collection", name },
      {
        event(data) {
          const { type, id } = data as { type: string; id: string };
          const current = reading.get(id);
          if (type === "deleted") {
            if (current) current.deleted = true;
            deliver(() => handlers.onDelete?.(id));
          } else if (current) {
            current.again = true;
          } else {
            void read(id, type === "created");
          }
        },
        reconnected: () => deliver(() => handlers.onReconnect?.()),
        failed: (error) => deliver(() => handlers.onError?.(error)),
      },
    );
    return () => {
      stopped = true;
      leave();
    };
  }

  function channel<T>(name: string): Channel<T> {
    if (typeof name !== "string" || !COLLECTION_NAME.test(name)) {
      throw new DropsiteError(
        "invalid_channel_name",
        "Channel names are 1 to 63 characters: lowercase letters, digits, _ and -, starting with a letter.",
      );
    }
    return {
      name,
      subscribe: (handler) =>
        connection.add(
          { kind: "channel", name },
          {
            event: (message) => handler(message as ChannelMessage<T>),
            reconnected: () => {},
            failed: (error) =>
              console.warn(`dropsite: channel ${name}: ${error.message}`),
          },
        ),
      publish: async (data) =>
        api<void>({
          method: "POST",
          path: `/sites/${(await getSession()).site}/channels/${name}/messages`,
          body: { data },
        }),
    };
  }

  function collection<T>(name: string): Collection<T> {
    if (typeof name !== "string" || !COLLECTION_NAME.test(name)) {
      throw new DropsiteError(
        "invalid_collection_name",
        "Collection names are 1 to 63 characters: lowercase letters, digits, _ and -, starting with a letter.",
      );
    }
    const base = async () => {
      const s = await getSession();
      return `/sites/${s.site}/collections/${name}/documents`;
    };
    const get = async (id: string) =>
      orNull(
        api<Document<T>>({
          method: "GET",
          path: `${await base()}/${encodeURIComponent(id)}`,
        }),
        "document_not_found",
      );
    return {
      name,
      get,
      subscribe: (handlers) => watch<T>(name, get, handlers),
      create: async (data, options = {}) =>
        api<Document<T>>({
          method: "POST",
          path: await base(),
          body:
            options.visibility === undefined
              ? { data }
              : { data, visibility: options.visibility },
        }),
      list: async (options = {}) =>
        api<DocumentList<T>>({
          method: "GET",
          path: `${await base()}${query({
            limit: options.limit,
            cursor: options.cursor,
            order: options.order,
            owner: options.owner,
          })}`,
        }),
      update: async (id, patch) =>
        api<Document<T>>({
          method: "PATCH",
          path: `${await base()}/${encodeURIComponent(id)}`,
          body: { data: patch },
        }),
      delete: async (id) => {
        await api<void>({
          method: "DELETE",
          path: `${await base()}/${encodeURIComponent(id)}`,
        });
      },
    };
  }

  const filesPath = async () => `/sites/${(await getSession()).site}/files`;

  return {
    auth: {
      async user() {
        return (await getSession()).user;
      },
      signIn(options = {}) {
        const returnTo =
          options.returnTo ?? `${env.location.pathname}${env.location.search}`;
        env.location.assign(
          `/_ds/login?return=${encodeURIComponent(returnTo)}`,
        );
        return new Promise<never>(() => {});
      },
      async signOut() {
        let res: Response;
        try {
          res = await doFetch("/_ds/logout", {
            method: "POST",
            credentials: "same-origin",
          });
        } catch (error) {
          throw networkError(error);
        }
        if (!res.ok && res.status !== 204) throw await errorFrom(res);
        connection.close();
        session = null;
      },
    },
    db: { collection },
    realtime: { channel },
    ai: {
      chat(messages, options = {}) {
        return chatStream(async () => {
          let s = await getSession();
          // Never retried: a chat costs tokens.
          const open = async (token: string | null) => {
            const headers: Record<string, string> = {
              "Content-Type": "application/json",
              Accept: "text/event-stream, application/json",
            };
            if (token) headers.Authorization = `Bearer ${token}`;
            try {
              return await doFetch(`${s.apiUrl}/sites/${s.site}/ai/chat`, {
                method: "POST",
                headers,
                credentials: "omit",
                signal: options.signal ?? null,
                body: JSON.stringify({
                  messages,
                  ...(options.maxTokens === undefined
                    ? {}
                    : { maxTokens: options.maxTokens }),
                }),
              });
            } catch (error) {
              throw networkError(error);
            }
          };
          let res = await open(s.token);
          if (res.status === 401 && s.token) {
            s = await getSession(true);
            res = await open(s.token);
          }
          if (!res.ok) throw await errorFrom(res);
          return res;
        });
      },
      async usage() {
        const s = await getSession();
        return api<AiUsage>({
          method: "GET",
          path: `/sites/${s.site}/ai/usage`,
        });
      },
    },
    files: {
      async upload(file, options = {}) {
        const s = await getSession();
        if (file.size > s.limits.maxUploadBytes) {
          throw new DropsiteError(
            "file_too_large",
            `The file is ${file.size} bytes; the maximum is ${s.limits.maxUploadBytes}.`,
            {
              details: {
                limit: "maxUploadBytes",
                max: s.limits.maxUploadBytes,
                actual: file.size,
              },
            },
          );
        }
        const bytes = await file.arrayBuffer();
        const sha256 = hex(await env.crypto.subtle.digest("SHA-256", bytes));
        const name =
          options.name ??
          (typeof (file as File).name === "string" && (file as File).name
            ? (file as File).name
            : "upload");
        const created = await api<{
          file: DropsiteFile;
          upload: {
            method: string;
            url: string;
            headers: Record<string, string>;
          };
        }>({
          method: "POST",
          path: await filesPath(),
          body: {
            name,
            size: file.size,
            contentType: file.type || "application/octet-stream",
            sha256,
          },
        });
        let put: Response;
        try {
          put = await doFetch(created.upload.url, {
            method: created.upload.method,
            headers: created.upload.headers,
            body: bytes,
            credentials: "omit",
          });
        } catch (error) {
          throw networkError(error);
        }
        if (!put.ok) throw await errorFrom(put);
        return api<DropsiteFile>({
          method: "POST",
          path: `${await filesPath()}/${encodeURIComponent(created.file.id)}/complete`,
        });
      },
      get: async (id) =>
        orNull(
          api<DropsiteFile>({
            method: "GET",
            path: `${await filesPath()}/${encodeURIComponent(id)}`,
          }),
          "file_not_found",
        ),
      list: async (options = {}) =>
        api<FileList>({
          method: "GET",
          path: `${await filesPath()}${query({
            limit: options.limit,
            cursor: options.cursor,
            owner: options.owner,
          })}`,
        }),
      async delete(id) {
        await api<void>({
          method: "DELETE",
          path: `${await filesPath()}/${encodeURIComponent(id)}`,
        });
      },
    },
  };
}
