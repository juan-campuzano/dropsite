/** Exit codes (spec/milestone-1/cli.md). */
export const EXIT = { ok: 0, failure: 1, usage: 2, auth: 3 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** CLI-side error codes; API errors keep the API's code. */
export type CliCode =
  | "usage"
  | "not_logged_in"
  | "no_site"
  | "folder_not_found"
  | "nothing_to_deploy"
  | "network_error"
  | "io_error";

/** An error that ends the command with `exit` and is reported with `code`. */
export class CliError extends Error {
  readonly code: string;
  readonly exit: ExitCode;
  readonly details?: Record<string, unknown>;
  /** Print the usage text after the message (usage errors). */
  readonly showUsage: boolean;

  constructor(
    code: CliCode | string,
    message: string,
    exit: ExitCode,
    options: { details?: Record<string, unknown>; showUsage?: boolean } = {},
  ) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exit = exit;
    this.details = options.details;
    this.showUsage = options.showUsage ?? false;
  }
}

export const usageError = (message: string) =>
  new CliError("usage", message, EXIT.usage, { showUsage: true });

export const notLoggedIn = () =>
  new CliError(
    "not_logged_in",
    "You are not logged in. Run `dropsite login --api-url <url>` or set DROPSITE_TOKEN.",
    EXIT.auth,
  );
