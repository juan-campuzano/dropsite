import type { Realtime } from "@dropsite/server";

/** Realtime adapter for AWS AppSync Events. Not implemented yet. */
export function createRealtimeAppsyncAdapter(
  _options: Record<string, unknown> = {},
): Realtime {
  throw new Error("@dropsite/adapter-realtime-appsync: not implemented yet");
}
