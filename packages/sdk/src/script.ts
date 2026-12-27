/**
 * Entry of the classic script served at `/_ds/sdk.js`: defines
 * `window.dropsite` with `auth`, `db`, `files`, `ai` and `DropsiteError`.
 */
import { ai, auth, db, DropsiteError, files, version } from "./index.js";

declare global {
  interface Window {
    dropsite: {
      auth: typeof auth;
      db: typeof db;
      files: typeof files;
      ai: typeof ai;
      DropsiteError: typeof DropsiteError;
      version: string;
    };
  }
}

window.dropsite = { auth, db, files, ai, DropsiteError, version };
