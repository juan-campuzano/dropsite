/**
 * dropsite browser SDK (placeholder).
 *
 * Planned surface:
 *   dropsite.db.collection(name).create / list / update / delete / subscribe
 *   dropsite.files.upload(file)
 *   dropsite.realtime.channel(name)
 *   dropsite.ai.chat(messages)
 *   dropsite.auth.user()
 */
export const version = "0.0.0";

function notImplemented(feature: string): never {
  throw new Error(`dropsite sdk: ${feature} is not implemented yet`);
}

export const db = {
  collection(name: string) {
    return notImplemented(`db.collection("${name}")`);
  },
};

export const auth = {
  user() {
    return notImplemented("auth.user()");
  },
};
