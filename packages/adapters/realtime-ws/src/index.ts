import type { Realtime } from "@dropsite/server";

/** Realtime adapter for a built-in Node WebSocket server. Not implemented yet. */
export function createRealtimeWsAdapter(
  _options: Record<string, unknown> = {},
): Realtime {
  throw new Error("@dropsite/adapter-realtime-ws: not implemented yet");
}
