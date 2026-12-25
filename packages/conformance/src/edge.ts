import { request as httpRequest } from "node:http";
import { config } from "./config.js";

export interface EdgeResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  text: string;
}

/** A request to the edge with the given Host, sending `rawPath` exactly as written. */
export function edge(
  method: string,
  host: string,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<EdgeResponse> {
  const [hostname, port] = config.edge.split(":");
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: hostname,
        port: Number(port ?? 80),
        method,
        path: rawPath,
        headers: { ...headers, host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body,
            text: body.toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export const siteHost = (name: string) => `${name}.${config.apps}`;
export const edgeGet = (
  name: string,
  rawPath: string,
  headers?: Record<string, string>,
) => edge("GET", siteHost(name), rawPath, headers);
