// Lambda@Edge origin response function on the default behavior of the sites
// distribution: what to answer when S3 has no object
// (spec/milestone-3/edge.md#not-found-lambdaedge). `handler.mjs` binds it to
// S3.
import { createHash } from "node:crypto";

const MAX_KEY_PATH_BYTES = 900;
/** Body limit of a generated origin response (1 MB), less room for headers. */
const MAX_BODY_BYTES = 1_000_000;
const PLATFORM_404 =
  '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Not found</title></head>\n<body><h1>Not found</h1><p>There is no site or page at this address.</p></body>\n</html>';

/** The part of an object's key under its version's prefix. */
export function objectPath(path) {
  return Buffer.byteLength(path) > MAX_KEY_PATH_BYTES
    ? `_ds/long/${createHash("sha256").update(path).digest("hex")}`
    : path;
}

const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");

/**
 * `storeFor(request)` answers `{ exists(key), read(key) }` on the bucket;
 * `read` gives the bytes or null.
 */
export function createNotFoundHandler(storeFor) {
  return async function handler(event) {
    const { request, response } = event.Records[0].cf;
    if (response.status !== "403" && response.status !== "404") return response;

    const sent = (name) => request.headers[name]?.[0]?.value;
    const isPublic = sent("x-dropsite-visibility") === "public";
    const answer = (status, statusDescription, headers, body) => {
      const all = {
        "Cache-Control": isPublic ? "no-cache" : "private, no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Strict-Transport-Security": "max-age=31536000",
        ...headers,
      };
      const out = {};
      // CloudFront refuses a response that drops these.
      for (const name of ["transfer-encoding", "via"])
        if (response.headers[name]) out[name] = response.headers[name];
      for (const [key, value] of Object.entries(all))
        out[key.toLowerCase()] = [{ key, value }];
      return { status, statusDescription, headers: out, ...body };
    };
    const notFound = (body) =>
      answer(
        "404",
        "Not Found",
        { "Content-Type": "text/html; charset=utf-8" },
        body,
      );
    const platform = () =>
      notFound({ body: PLATFORM_404, bodyEncoding: "text" });

    const version = /^sites\/[^/]+\/[^/]+\//.exec(
      decodeURIComponent(request.uri.slice(1)),
    );
    if (!version) return platform();
    const prefix = version[0];
    const store = storeFor(request);

    const path = decodeURIComponent(sent("x-dropsite-path") ?? "");
    const isDirectoryCandidate =
      path !== "" &&
      !path.startsWith("/") &&
      !path.endsWith("/") &&
      !path.includes("//");
    if (
      isDirectoryCandidate &&
      (await store.exists(prefix + objectPath(`${path}/index.html`)))
    ) {
      const asked = sent("x-dropsite-query");
      const query = asked ? `?${asked}` : "";
      return answer("308", "Permanent Redirect", {
        Location: `/${encodePath(path)}/${query}`,
      });
    }

    const page = await store.read(`${prefix}404.html`, MAX_BODY_BYTES);
    if (!page) return platform();
    const text = page.toString("utf8");
    const bodyEncoding = Buffer.from(text, "utf8").equals(page)
      ? "text"
      : "base64";
    const body = bodyEncoding === "text" ? text : page.toString("base64");
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) return platform();
    return notFound({ body, bodyEncoding });
  };
}
