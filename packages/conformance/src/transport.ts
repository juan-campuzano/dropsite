import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { config, onAws } from "./config.js";

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface SendOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** False to ask a site at once, inside the consistency window. */
  settle?: boolean;
}

let changedAt = 0;

/** Call after a finalize, delete or visibility change. */
export function edgeChanged(): void {
  changedAt = Date.now();
}

/** Resolves once the last change has had the edge's consistency window. */
export async function edgeSettled(): Promise<void> {
  const wait = changedAt + config.consistencyMs - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

const appsName = config.apps.split(":")[0]!.toLowerCase();

/**
 * One request with `host` as the `Host`, sending `path` exactly as written.
 * Against Docker everything goes to the one edge address, so no DNS for
 * `*.<apps domain>` is needed. On AWS it goes to the host itself over HTTPS;
 * a host with two labels connects as the site below it, which has the DNS
 * record and the certificate.
 */
export async function send(
  host: string,
  path: string,
  options: SendOptions = {},
): Promise<RawResponse> {
  const [name = "", port] = host.toLowerCase().split(":");
  const onSite = name.endsWith(`.${appsName}`);
  if (onSite && options.settle !== false) await edgeSettled();
  const servername = onSite
    ? `${name
        .slice(0, -appsName.length - 1)
        .split(".")
        .at(-1)}.${appsName}`
    : name;
  const [edgeHost, edgePort] = config.edge.split(":");
  const target = onAws
    ? { host: servername, servername, port: Number(port ?? 443) }
    : { host: edgeHost, port: Number(edgePort ?? 80) };
  return new Promise((resolve, reject) => {
    const req = (onAws ? httpsRequest : httpRequest)(
      {
        ...target,
        method: options.method ?? "GET",
        path,
        headers: { ...options.headers, host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}
