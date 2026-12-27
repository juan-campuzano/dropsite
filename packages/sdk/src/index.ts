/**
 * dropsite browser SDK (spec/milestone-2/sdk.md, spec/milestone-4/):
 * `auth`, `db`, `files`, `ai` and `realtime` for a site's pages. Pages
 * without a bundler load the same API from `/_ds/sdk.js`, which defines
 * `window.dropsite`.
 */
import { createDropsite } from "./client.js";
import type { Dropsite } from "./types.js";

export { createDropsite } from "./client.js";
export type { DropsiteEnvironment } from "./client.js";
export { DropsiteError } from "./errors.js";
export type { SdkErrorCode } from "./errors.js";
export type * from "./types.js";

export const version = "0.2.0";

let instance: Dropsite | null = null;
/** The SDK bound to the current page, made on first use. */
function current(): Dropsite {
  instance ??= createDropsite({
    fetch: (input, init) => globalThis.fetch(input, init),
    location: globalThis.location,
    crypto: globalThis.crypto,
  });
  return instance;
}

export const auth: Dropsite["auth"] = {
  user: () => current().auth.user(),
  signIn: (options) => current().auth.signIn(options),
  signOut: () => current().auth.signOut(),
};

export const db: Dropsite["db"] = {
  collection: <T = Record<string, unknown>>(name: string) =>
    current().db.collection<T>(name),
};

export const files: Dropsite["files"] = {
  upload: (file, options) => current().files.upload(file, options),
  get: (id) => current().files.get(id),
  list: (options) => current().files.list(options),
  delete: (id) => current().files.delete(id),
};

export const ai: Dropsite["ai"] = {
  chat: (messages, options) => current().ai.chat(messages, options),
  usage: () => current().ai.usage(),
};

export const realtime: Dropsite["realtime"] = {
  channel: <T = unknown>(name: string) => current().realtime.channel<T>(name),
};
