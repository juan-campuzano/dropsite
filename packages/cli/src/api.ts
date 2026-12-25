import { CliError, EXIT } from "./errors.js";
import type { CliIo } from "./io.js";

export const REQUEST_IDLE_TIMEOUT_MS = 30_000;
const BACKOFF_MS = [500, 1000, 2000];
const MAX_RETRY_AFTER_SECONDS = 60;

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    requestId?: string;
  };
}

/** An error answer from the API, kept with its status and body. */
export class ApiResponseError extends CliError {
  readonly status: number;
  constructor(status: number, body: ApiErrorBody["error"]) {
    super(body.code, body.message, status === 401 ? EXIT.auth : EXIT.failure, {
      details: body.details,
    });
    this.status = status;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Raw body for uploads; a function so a retry can create a fresh stream. */
  rawBody?: () => BodyInit;
  headers?: Record<string, string>;
  /** Send the access token (false for upload URLs). */
  auth?: boolean;
  /** Called with each byte count sent (raw bodies only), for progress. */
  idleTimeoutMs?: number;
}

/**
 * HTTP client with the CLI's network rules: 30 seconds without progress
 * times out; network errors and 5xx are retried 3 times (0.5 s, 1 s, 2 s);
 * 429 is retried after Retry-After when it is at most 60 seconds; other 4xx
 * are not retried.
 */
export class ApiClient {
  constructor(
    private readonly io: CliIo,
    readonly apiUrl: string,
    private readonly token: string | undefined,
  ) {}

  /** Calls `<apiUrl><path>` and returns the parsed JSON body (or null for 204). */
  async json<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const res = await this.send(`${this.apiUrl}${path}`, {
      ...options,
      auth: options.auth ?? true,
    });
    if (res.status === 204) return null as T;
    return (await res.json()) as T;
  }

  /** Sends a request to an absolute URL (for uploads), with the same rules. */
  async send(url: string, options: RequestOptions = {}): Promise<Response> {
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await this.once(url, options);
      } catch (error) {
        if (error instanceof CliError) throw error;
        if (attempt < BACKOFF_MS.length) {
          await this.io.sleep(BACKOFF_MS[attempt++]!);
          continue;
        }
        throw new CliError(
          "network_error",
          `Could not reach ${new URL(url).origin}: ${(error as Error).message}`,
          EXIT.failure,
        );
      }
      if (res.ok) return res;

      const retryAfter = Number(res.headers.get("retry-after"));
      if (res.status >= 500 && attempt < BACKOFF_MS.length) {
        await res.body?.cancel().catch(() => {});
        await this.io.sleep(BACKOFF_MS[attempt++]!);
        continue;
      }
      if (
        res.status === 429 &&
        attempt < BACKOFF_MS.length &&
        Number.isFinite(retryAfter) &&
        retryAfter > 0 &&
        retryAfter <= MAX_RETRY_AFTER_SECONDS
      ) {
        await res.body?.cancel().catch(() => {});
        attempt++;
        await this.io.sleep(retryAfter * 1000);
        continue;
      }
      throw new ApiResponseError(res.status, await errorBody(res));
    }
  }

  private async once(url: string, options: RequestOptions): Promise<Response> {
    const controller = new AbortController();
    const idleMs = options.idleTimeoutMs ?? REQUEST_IDLE_TIMEOUT_MS;
    let timer = setTimeout(
      () => controller.abort(new Error("timed out")),
      idleMs,
    );
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => controller.abort(new Error("timed out")),
        idleMs,
      );
    };
    const headers: Record<string, string> = {
      accept: "application/json",
      ...options.headers,
    };
    if (options.auth && this.token)
      headers.authorization = `Bearer ${this.token}`;
    let body: BodyInit | undefined;
    if (options.rawBody) {
      body = withProgress(options.rawBody(), touch);
    } else if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    try {
      return await this.io.fetch(url, {
        method: options.method ?? "GET",
        headers,
        body,
        signal: controller.signal,
        // Needed by Node's fetch for streamed request bodies.
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      } as RequestInit);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Wraps a stream body so every chunk sent counts as progress. */
function withProgress(body: BodyInit, onChunk: () => void): BodyInit {
  if (!(body instanceof ReadableStream)) return body;
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else {
        onChunk();
        controller.enqueue(value);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

async function errorBody(res: Response): Promise<ApiErrorBody["error"]> {
  try {
    const parsed = (await res.json()) as Partial<ApiErrorBody>;
    if (parsed.error && typeof parsed.error.code === "string")
      return parsed.error;
  } catch {
    // Not a dropsite error body.
  }
  return {
    code: `http_${res.status}`,
    message: `The API answered ${res.status} ${res.statusText}.`,
  };
}
