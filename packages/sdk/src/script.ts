/**
 * Entry of the classic script served at `/_ds/sdk.js`: defines
 * `window.dropsite` with `auth`, `db`, `files`, `ai`,
 * `realtime` and `DropsiteError`.
 */
import {
  ai,
  auth,
  db,
  DropsiteError,
  files,
  realtime,
  version,
} from "./index.js";

declare global {
  interface Window {
    dropsite: {
      auth: typeof auth;
      db: typeof db;
      files: typeof files;
      ai: typeof ai;
      realtime: typeof realtime;
      DropsiteError: typeof DropsiteError;
      version: string;
    };
  }
}

window.dropsite = {
  auth,
  db,
  files,
  ai,
  realtime,
  DropsiteError,
  version,
};
