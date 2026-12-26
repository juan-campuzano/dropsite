/** Codes the SDK itself uses, besides the API's own error codes. */
export type SdkErrorCode =
  | "network_error"
  | "unauthenticated"
  | "invalid_collection_name"
  | "file_too_large";

/** Every failure of the SDK (spec/milestone-2/sdk.md#errors). */
export class DropsiteError extends Error {
  /** The API's error code, or one of the SDK's. */
  readonly code: string;
  /** The HTTP status, or 0 when there was no response. */
  readonly status: number;
  /** The API's `details`, when present. */
  readonly details?: Record<string, unknown>;
  /** The API's request id, when present. */
  readonly requestId?: string;
  /** Seconds from `Retry-After` on 429, when present. */
  readonly retryAfter?: number;

  constructor(
    code: string,
    message: string,
    init: {
      status?: number | undefined;
      details?: Record<string, unknown> | undefined;
      requestId?: string | undefined;
      retryAfter?: number | undefined;
    } = {},
  ) {
    super(message);
    this.name = "DropsiteError";
    this.code = code;
    this.status = init.status ?? 0;
    if (init.details !== undefined) this.details = init.details;
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.retryAfter !== undefined) this.retryAfter = init.retryAfter;
  }
}
