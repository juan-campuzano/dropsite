import { ApiClient } from "../api.js";
import { writeConfig } from "../config.js";
import {
  normalizeApiUrl,
  resolveCredentials,
  type GlobalOptions,
} from "../context.js";
import { CliError, EXIT } from "../errors.js";
import type { CliIo } from "../io.js";
import type { Output } from "../output.js";

interface Me {
  id: string;
  name: string;
  email?: string;
}

/** `dropsite login [--api-url URL] [--with-token]` */
export async function login(
  io: CliIo,
  out: Output,
  global: GlobalOptions,
  options: { withToken: boolean },
): Promise<number> {
  const { apiUrl: resolved, stored } = await resolveCredentials(io, global);
  let apiUrl = resolved;
  if (!apiUrl) {
    if (!io.stdinIsTTY) {
      throw new CliError(
        "usage",
        "No API URL. Pass --api-url, for example --api-url http://api.localhost:8080/v1.",
        EXIT.usage,
      );
    }
    apiUrl = normalizeApiUrl(
      await io.prompt("API URL (for example http://api.localhost:8080/v1): "),
    );
  }

  let token: string;
  if (options.withToken) {
    token = (await io.readStdin()).split(/\r?\n/)[0]!.trim();
  } else if (io.stdinIsTTY) {
    token = (await io.prompt("Access token: ", { hidden: true })).trim();
  } else {
    throw new CliError(
      "usage",
      "No terminal to ask for the token. Pipe it in with --with-token.",
      EXIT.usage,
    );
  }
  if (!token) throw new CliError("usage", "The token is empty.", EXIT.usage);

  let me: Me;
  try {
    me = await new ApiClient(io, apiUrl, token).json<Me>("/me");
  } catch (error) {
    if (error instanceof CliError && error.exit === EXIT.auth) {
      throw new CliError("unauthenticated", "Invalid token.", EXIT.auth);
    }
    throw error;
  }

  await writeConfig(io, { ...stored, apiUrl, token });
  out.info(`Logged in as ${me.name}${me.email ? ` (${me.email})` : ""}.`);
  out.result(null, { user: me, apiUrl });
  return EXIT.ok;
}

/** `dropsite logout`: forgets the token, keeps the API URL. */
export async function logout(io: CliIo, out: Output): Promise<number> {
  const { stored } = await resolveCredentials(io, { json: out.json });
  if (stored.token !== undefined) {
    const { token: _token, ...rest } = stored;
    await writeConfig(io, rest);
  }
  out.info("Logged out.");
  out.result(null, { loggedOut: true });
  return EXIT.ok;
}
