import { configPath, writeConfig, type StoredConfig } from "./config.js";
import { CliError, EXIT } from "./errors.js";
import type { CliIo } from "./io.js";
import { KeychainUnavailable } from "./keychain.js";
import type { Output } from "./output.js";

/** `DROPSITE_CREDENTIAL_STORE` (spec/milestone-2/cli.md#credentials). */
export type CredentialStore = "auto" | "keychain" | "file";

export function credentialStore(io: CliIo): CredentialStore {
  const raw = io.env.DROPSITE_CREDENTIAL_STORE || "auto";
  if (raw === "auto" || raw === "keychain" || raw === "file") return raw;
  throw new CliError(
    "usage",
    `DROPSITE_CREDENTIAL_STORE must be auto, keychain or file, got "${raw}".`,
    EXIT.usage,
  );
}

const noKeychain = (reason: string) =>
  new CliError(
    "keychain_unavailable",
    `No keychain is available (${reason}). Unset DROPSITE_CREDENTIAL_STORE or set it to file.`,
    EXIT.failure,
  );

function keychainOf(io: CliIo) {
  if (!io.keychain)
    throw new KeychainUnavailable("this platform has no supported keychain");
  return io.keychain;
}

/**
 * The stored token for `apiUrl`: a milestone 1 token in the config file
 * first (it keeps working), then the keychain unless the store is `file`.
 */
export async function readStoredToken(
  io: CliIo,
  apiUrl: string | undefined,
  stored: StoredConfig,
): Promise<string | undefined> {
  if (stored.token) return stored.token;
  const store = credentialStore(io);
  if (store === "file" || !apiUrl) return undefined;
  try {
    return (await keychainOf(io).get(apiUrl)) ?? undefined;
  } catch (error) {
    if (!(error instanceof KeychainUnavailable)) throw error;
    if (store === "keychain") throw noKeychain(error.message);
    return undefined;
  }
}

/**
 * Stores a new token: in the keychain when one is available (and the config
 * file keeps only the API URL), otherwise in the config file with a warning.
 */
export async function saveToken(
  io: CliIo,
  out: Output,
  apiUrl: string,
  token: string,
  stored: StoredConfig,
): Promise<void> {
  const { token: _old, ...rest } = stored;
  const store = credentialStore(io);
  if (store !== "file") {
    try {
      await keychainOf(io).set(apiUrl, token);
      await writeConfig(io, { ...rest, apiUrl });
      return;
    } catch (error) {
      if (!(error instanceof KeychainUnavailable)) throw error;
      if (store === "keychain") throw noKeychain(error.message);
      out.warn(
        `no keychain is available, so the token is stored in ${configPath(io)}, readable only by you.`,
      );
    }
  }
  await writeConfig(io, { ...rest, apiUrl, token });
}

/** Removes the stored token from the keychain and the config file. */
export async function removeStoredToken(
  io: CliIo,
  apiUrl: string | undefined,
  stored: StoredConfig,
): Promise<void> {
  if (credentialStore(io) !== "file" && apiUrl && io.keychain) {
    try {
      await io.keychain.delete(apiUrl);
    } catch (error) {
      if (!(error instanceof KeychainUnavailable)) throw error;
    }
  }
  if (stored.token !== undefined) {
    const { token: _token, ...rest } = stored;
    await writeConfig(io, rest);
  }
}
