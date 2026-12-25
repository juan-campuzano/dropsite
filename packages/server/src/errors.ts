/**
 * Error catalog for the dropsite API (spec/milestone-1/limits-and-errors.md).
 *
 * Every error response has the body
 * `{"error": {"code", "message", "details"?, "requestId"}}`. Clients branch on
 * `code`, never on `message`.
 */

export const ERROR_STATUS = {
  invalid_request: 400,
  invalid_site_name: 400,
  visibility_not_supported: 400,
  invalid_path: 400,
  duplicate_path: 400,
  unauthenticated: 401,
  site_limit_reached: 403,
  invalid_upload_token: 403,
  site_not_found: 404,
  deploy_not_found: 404,
  not_found: 404,
  method_not_allowed: 405,
  site_name_taken: 409,
  site_name_reserved: 409,
  site_name_unavailable: 409,
  deploy_not_pending: 409,
  deploy_incomplete: 409,
  upload_expired: 410,
  payload_too_large: 413,
  file_too_large: 413,
  too_many_files: 413,
  site_too_large: 413,
  size_mismatch: 422,
  hash_mismatch: 422,
  rate_limited: 429,
  internal_error: 500,
  service_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;
export type ErrorStatus = (typeof ERROR_STATUS)[ErrorCode];

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
    requestId: string;
  };
}

/** Thrown by route handlers and middleware; turned into an error response. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: ErrorStatus;
  readonly details?: Record<string, unknown>;
  /** Extra response headers, such as `Retry-After` or `Allow`. */
  readonly headers: Record<string, string>;

  constructor(
    code: ErrorCode,
    message: string,
    options: {
      details?: Record<string, unknown>;
      headers?: Record<string, string>;
    } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.details = options.details;
    this.headers = options.headers ?? {};
  }

  toBody(requestId: string): ErrorBody {
    const error: ErrorBody["error"] = {
      code: this.code,
      message: this.message,
      requestId,
    };
    if (this.details !== undefined) error.details = this.details;
    return { error };
  }
}
