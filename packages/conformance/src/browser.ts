import { request as httpRequest } from "node:http";
import { config } from "./config.js";

export const apiOrigin = new URL(config.apiUrl).origin;

export interface BrowserResponse {
  url: string;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  setCookies: string[];
  text: string;
  header(name: string): string | undefined;
  json<T = any>(): T;
}

/**
 * One HTTP request through the edge, with the URL's host as `Host`, so site
 * origins work without DNS for `*.<apps domain>`.
 */
export function rawRequest(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {},
): Promise<BrowserResponse> {
  const target = new URL(url);
  const [hostname, port] = config.edge.split(":");
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: hostname,
        port: Number(port ?? 80),
        method: init.method ?? "GET",
        path: `${target.pathname}${target.search}`,
        headers: { ...init.headers, host: target.host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const headers = res.headers;
          resolve({
            url,
            status: res.statusCode!,
            headers,
            setCookies: (headers["set-cookie"] as string[] | undefined) ?? [],
            text,
            header: (name) => {
              const value = headers[name.toLowerCase()];
              return Array.isArray(value) ? value.join(", ") : value;
            },
            json: () => JSON.parse(text),
          });
        });
      },
    );
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

export interface Hop {
  url: string;
  status: number;
  location: string | null;
}

/**
 * A browser for the sign-in criteria: one cookie jar per host (host-only
 * cookies, which is all dropsite sets), redirects followed on request, and
 * forms posted with the API origin as `Origin`.
 */
export class Browser {
  readonly jar = new Map<string, Map<string, string>>();

  cookies(host: string): Map<string, string> {
    let jar = this.jar.get(host);
    if (!jar) this.jar.set(host, (jar = new Map()));
    return jar;
  }

  cookie(url: string, name: string): string | undefined {
    return this.cookies(new URL(url).host).get(name);
  }

  clear(url: string): void {
    this.jar.delete(new URL(url).host);
  }

  async request(
    url: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | Buffer;
    } = {},
  ): Promise<BrowserResponse> {
    const host = new URL(url).host;
    const jar = this.cookies(host);
    const headers = { ...init.headers };
    if (jar.size > 0 && headers.cookie === undefined)
      headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await rawRequest(url, { ...init, headers });
    for (const cookie of res.setCookies) {
      const [pair] = cookie.split(";");
      const index = pair!.indexOf("=");
      const name = pair!.slice(0, index).trim();
      const value = pair!.slice(index + 1);
      if (/max-age=0(;|$)/i.test(cookie) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  }

  /** GET `url` and follow redirects (at most 10); every hop is returned. */
  async go(url: string): Promise<{ hops: Hop[]; last: BrowserResponse }> {
    const hops: Hop[] = [];
    let current = url;
    for (let i = 0; i < 10; i++) {
      const res = await this.request(current);
      const location = res.header("location") ?? null;
      hops.push({ url: current, status: res.status, location });
      if (![301, 302, 303, 307, 308].includes(res.status) || !location)
        return { hops, last: res };
      current = new URL(location, current).toString();
    }
    throw new Error(`too many redirects from ${url}`);
  }

  /** Posts a form to the API host and follows the redirect it answers with. */
  async postForm(
    path: string,
    fields: Record<string, string>,
    options: { origin?: string; follow?: boolean } = {},
  ): Promise<{ first: BrowserResponse; hops: Hop[]; last: BrowserResponse }> {
    const url = path.startsWith("http") ? path : `${apiOrigin}${path}`;
    const first = await this.request(url, {
      method: "POST",
      headers: {
        origin: options.origin ?? apiOrigin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    });
    const location = first.header("location");
    if (options.follow === false || first.status !== 302 || !location)
      return { first, hops: [], last: first };
    const followed = await this.go(new URL(location, url).toString());
    return { first, ...followed };
  }
}

/** The hidden fields of the form on `html` that carries `marker` (a value or an action). */
export function formFields(
  html: string,
  marker: string,
): Record<string, string> {
  const form = html.split("<form").find((f) => f.includes(marker));
  if (!form) throw new Error(`no form with ${marker} in the page`);
  const body = form.split("</form>")[0]!;
  const fields: Record<string, string> = {};
  for (const m of body.matchAll(
    /<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g,
  ))
    fields[m[1]!] = m[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"');
  return fields;
}
