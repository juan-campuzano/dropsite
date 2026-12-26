import { ApiClient, ApiResponseError } from "../api.js";
import { readConfig } from "../config.js";
import {
  authenticatedClient,
  normalizeApiUrl,
  resolveCredentials,
  type GlobalOptions,
} from "../context.js";
import {
  readStoredToken,
  removeStoredToken,
  saveToken,
} from "../credentials.js";
import { CliError, EXIT } from "../errors.js";
import type { CliIo } from "../io.js";
import type { Output } from "../output.js";

export interface Me {
  id: string;
  name: string;
  email?: string;
}

interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

interface DeviceToken {
  token: string;
  tokenId: string;
  user: Me;
}

/**
 * `dropsite login [--api-url URL] [--with-token] [--no-browser]`
 * (spec/milestone-2/cli.md#dropsite-login).
 */
export async function login(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  options: { withToken: boolean; noBrowser: boolean },
): Promise<number> {
  const stored = await readConfig(io);
  const raw =
    global.apiUrl ?? (io.env.DROPSITE_API_URL || undefined) ?? stored.apiUrl;
  let apiUrl: string;
  if (raw) apiUrl = normalizeApiUrl(raw);
  else if (io.stdinIsTTY) {
    apiUrl = normalizeApiUrl(
      await io.prompt("API URL (for example http://api.localhost:8080/v1): "),
    );
  } else {
    throw new CliError(
      "usage",
      "No API URL. Pass --api-url, for example --api-url http://api.localhost:8080/v1.",
      EXIT.usage,
    );
  }

  const { token, user } = options.withToken
    ? await withToken(io, apiUrl)
    : await deviceFlow(io, out, apiUrl, options.noBrowser);

  await saveToken(io, out, apiUrl, token, stored);
  out.info(`Logged in as ${user.name}${user.email ? ` (${user.email})` : ""}.`);
  out.result(null, { user, apiUrl });
  return EXIT.ok;
}

/** Milestone 1 login: a token from stdin, checked with `GET /me`. */
async function withToken(io: CliIo, apiUrl: string) {
  const token = (await io.readStdin()).split(/\r?\n/)[0]!.trim();
  if (!token) throw new CliError("usage", "The token is empty.", EXIT.usage);
  try {
    const user = await new ApiClient(io, apiUrl, token).json<Me>("/me");
    return { token, user };
  } catch (error) {
    if (error instanceof CliError && error.exit === EXIT.auth) {
      throw new CliError("unauthenticated", "Invalid token.", EXIT.auth);
    }
    throw error;
  }
}

/** The device-code flow (spec/milestone-2/tokens-and-cli-login.md#device-code-flow). */
async function deviceFlow(
  io: CliIo,
  out: Output,
  apiUrl: string,
  noBrowser: boolean,
): Promise<{ token: string; user: Me }> {
  const client = new ApiClient(io, apiUrl, undefined);
  const clientName = `dropsite CLI on ${io.hostname || "this computer"}`.slice(
    0,
    100,
  );
  const start = await client.json<DeviceStart>("/auth/device", {
    method: "POST",
    auth: false,
    body: { clientName },
  });
  out.info(
    `Open ${start.verificationUriComplete} and check that it shows ${start.userCode}.`,
  );
  if (io.stdoutIsTTY && !noBrowser) {
    await io.openBrowser(start.verificationUriComplete).catch(() => {});
  }

  let interval = Math.max(1, start.interval);
  for (;;) {
    await io.sleep(interval * 1000);
    try {
      return await client.json<DeviceToken>("/auth/device/token", {
        method: "POST",
        auth: false,
        body: { deviceCode: start.deviceCode },
      });
    } catch (error) {
      if (!(error instanceof ApiResponseError)) throw error;
      switch (error.code) {
        case "authorization_pending":
          continue;
        case "slow_down":
          interval += 5;
          continue;
        case "access_denied":
          throw new CliError(
            "login_denied",
            "The login was denied. Nothing was stored.",
            EXIT.failure,
          );
        case "expired_token":
        case "invalid_device_code":
          throw new CliError(
            "login_expired",
            "The login code expired before it was approved. Run `dropsite login` again.",
            EXIT.failure,
          );
        default:
          throw error;
      }
    }
  }
}

/**
 * `dropsite logout`: revokes the stored token on the server, then removes it
 * (spec/milestone-2/cli.md#dropsite-logout).
 */
export async function logout(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
): Promise<number> {
  const { apiUrl, stored, fromEnv, token } = await resolveCredentials(
    io,
    global,
  );
  // A token from DROPSITE_TOKEN is never revoked, only a stored one.
  const storedToken = fromEnv
    ? await readStoredToken(io, apiUrl, stored)
    : token;
  if (storedToken && apiUrl) {
    try {
      await new ApiClient(io, apiUrl, storedToken).json("/tokens/current", {
        method: "DELETE",
      });
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      out.warn(
        !(error instanceof ApiResponseError)
          ? `could not reach the server to revoke the token (${error.message}); it is removed from this computer.`
          : error.status === 401
            ? "the server no longer accepted the token; it is removed from this computer."
            : `the server did not revoke the token (${error.message}); it is removed from this computer.`,
      );
    }
  }
  await removeStoredToken(io, apiUrl, stored);
  if (fromEnv) {
    out.warn(
      "DROPSITE_TOKEN is set; that token is not revoked and still works.",
    );
  }
  out.info("Logged out.");
  out.result(null, { loggedOut: true });
  return EXIT.ok;
}

/** `dropsite whoami` */
export async function whoami(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
): Promise<number> {
  const client = await authenticatedClient(io, global);
  const user = await client.json<Me>("/me");
  out.result(`${user.name} ${user.email ?? ""}`.trimEnd(), { user });
  return EXIT.ok;
}
