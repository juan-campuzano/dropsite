import { config } from "./config.js";
import { send } from "./transport.js";

export interface EdgeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text: string;
}

/** A request to the edge with the given Host, sending `rawPath` exactly as written. */
export async function edge(
  method: string,
  host: string,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<EdgeResponse> {
  const res = await send(host, rawPath, { method, headers });
  return { ...res, text: res.body.toString("utf8") };
}

export const siteHost = (name: string) => `${name}.${config.apps}`;
export const edgeGet = (
  name: string,
  rawPath: string,
  headers?: Record<string, string>,
) => edge("GET", siteHost(name), rawPath, headers);
